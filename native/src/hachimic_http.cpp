#include "hachimic_http.hpp"
#include "stream_player.hpp"
#include "win_util.hpp"

#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <bcrypt.h>

#include <algorithm>
#include <chrono>
#include <cstdio>
#include <filesystem>
#include <fstream>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

namespace hachimic {

namespace {

constexpr const char* kLoopbackHost = "127.0.0.1";

void append_log(const std::string& msg, const std::string& debug_log_path, bool debug_enabled) {
  if (!debug_enabled && debug_log_path.empty()) return;
  std::filesystem::path target;
  if (!debug_log_path.empty()) {
    target = std::filesystem::path(utf8_to_wide(debug_log_path));
  } else {
    target = std::filesystem::temp_directory_path() / L"hachimic-hook-speak.log";
  }
  try {
    std::ofstream ofs(target, std::ios::binary | std::ios::app);
    if (ofs) {
      ofs << msg << "\n";
    }
  } catch (...) {
  }
}

struct WsaGuard {
  bool ok = false;
  WsaGuard() {
    WSADATA wsa{};
    ok = (WSAStartup(MAKEWORD(2, 2), &wsa) == 0);
  }
  ~WsaGuard() {
    if (ok) WSACleanup();
  }
};

struct SocketGuard {
  SOCKET sock = INVALID_SOCKET;
  SocketGuard() = default;
  explicit SocketGuard(SOCKET s) : sock(s) {}
  ~SocketGuard() { close(); }
  SocketGuard(const SocketGuard&) = delete;
  SocketGuard& operator=(const SocketGuard&) = delete;
  SocketGuard(SocketGuard&& o) noexcept : sock(o.sock) { o.sock = INVALID_SOCKET; }
  SocketGuard& operator=(SocketGuard&& o) noexcept {
    if (this != &o) {
      close();
      sock = o.sock;
      o.sock = INVALID_SOCKET;
    }
    return *this;
  }
  void close() {
    if (sock != INVALID_SOCKET) {
      closesocket(sock);
      sock = INVALID_SOCKET;
    }
  }
};

bool random_hex_nonce(size_t num_bytes, std::string& out_hex) {
  std::vector<uint8_t> buf(num_bytes);
  const NTSTATUS st = BCryptGenRandom(
      nullptr, buf.data(), static_cast<ULONG>(buf.size()), BCRYPT_USE_SYSTEM_PREFERRED_RNG);
  if (st < 0) return false;
  out_hex = hex_encode(buf.data(), buf.size());
  return true;
}

bool hmac_sha256_hex(const std::string& key, const std::string& message, std::string& out_hex) {
  BCRYPT_ALG_HANDLE alg = nullptr;
  BCRYPT_HASH_HANDLE hash = nullptr;
  bool ok = false;
  do {
    if (BCryptOpenAlgorithmProvider(&alg, BCRYPT_SHA256_ALGORITHM, nullptr, BCRYPT_ALG_HANDLE_HMAC_FLAG) < 0) {
      break;
    }
    DWORD hash_len = 0;
    DWORD cb_data = 0;
    if (BCryptGetProperty(alg, BCRYPT_HASH_LENGTH, reinterpret_cast<PUCHAR>(&hash_len), sizeof(DWORD), &cb_data, 0) < 0) {
      break;
    }
    if (BCryptCreateHash(alg, &hash, nullptr, 0,
                         reinterpret_cast<PUCHAR>(const_cast<char*>(key.data())),
                         static_cast<ULONG>(key.size()), 0) < 0) {
      break;
    }
    if (BCryptHashData(hash,
                       reinterpret_cast<PUCHAR>(const_cast<char*>(message.data())),
                       static_cast<ULONG>(message.size()), 0) < 0) {
      break;
    }
    std::vector<uint8_t> digest(hash_len);
    if (BCryptFinishHash(hash, digest.data(), hash_len, 0) < 0) {
      break;
    }
    out_hex = hex_encode(digest.data(), digest.size());
    ok = true;
  } while (false);

  if (hash) BCryptDestroyHash(hash);
  if (alg) BCryptCloseAlgorithmProvider(alg, 0);
  return ok;
}

bool send_all(SOCKET sock, const std::string& data) {
  size_t sent = 0;
  while (sent < data.size()) {
    const int n = send(sock, data.data() + sent, static_cast<int>(data.size() - sent), 0);
    if (n <= 0) return false;
    sent += static_cast<size_t>(n);
  }
  return true;
}

class BufferedSocketReader {
 public:
  explicit BufferedSocketReader(SOCKET s) : sock_(s) {}

  bool read_line(std::string& out_line) {
    out_line.clear();
    for (;;) {
      const size_t pos = buf_.find('\n', offset_);
      if (pos != std::string::npos) {
        out_line.assign(buf_.data() + offset_, pos - offset_);
        offset_ = pos + 1;
        if (!out_line.empty() && out_line.back() == '\r') out_line.pop_back();
        compact_if_needed();
        return true;
      }
      if (!fill()) {
        if (offset_ < buf_.size()) {
          out_line.assign(buf_.data() + offset_, buf_.size() - offset_);
          offset_ = buf_.size();
          if (!out_line.empty() && out_line.back() == '\r') out_line.pop_back();
          return true;
        }
        return false;
      }
    }
  }

  bool read_exact(size_t n, std::string& out) {
    out.clear();
    out.reserve(n);
    while (out.size() < n) {
      const size_t avail = buf_.size() - offset_;
      if (avail > 0) {
        const size_t take = std::min(avail, n - out.size());
        out.append(buf_.data() + offset_, take);
        offset_ += take;
        compact_if_needed();
      } else if (!fill()) {
        return false;
      }
    }
    return true;
  }

  bool read_to_eof(std::string& out) {
    out.clear();
    if (offset_ < buf_.size()) {
      out.append(buf_.data() + offset_, buf_.size() - offset_);
      offset_ = buf_.size();
      buf_.clear();
      offset_ = 0;
    }
    char tmp[8192];
    for (;;) {
      const int r = recv(sock_, tmp, sizeof(tmp), 0);
      if (r <= 0) break;
      out.append(tmp, static_cast<size_t>(r));
    }
    return true;
  }

 private:
  bool fill() {
    char tmp[8192];
    const int r = recv(sock_, tmp, sizeof(tmp), 0);
    if (r <= 0) return false;
    buf_.append(tmp, static_cast<size_t>(r));
    return true;
  }

  void compact_if_needed() {
    if (offset_ >= buf_.size()) {
      buf_.clear();
      offset_ = 0;
    } else if (offset_ > 65536) {
      buf_.erase(0, offset_);
      offset_ = 0;
    }
  }

  SOCKET sock_;
  std::string buf_;
  size_t offset_ = 0;
};

struct HttpHeaders {
  int status_code = 0;
  int64_t content_length = -1;
  bool chunked = false;
};

bool read_http_headers(BufferedSocketReader& reader, HttpHeaders& headers) {
  std::string line;
  if (!reader.read_line(line)) return false;
  // Parse "HTTP/1.1 200 OK"
  const size_t sp1 = line.find(' ');
  if (sp1 == std::string::npos) return false;
  size_t sp2 = line.find(' ', sp1 + 1);
  const std::string code_str = (sp2 == std::string::npos)
                                   ? line.substr(sp1 + 1)
                                   : line.substr(sp1 + 1, sp2 - sp1 - 1);
  try {
    headers.status_code = std::stoi(code_str);
  } catch (...) {
    return false;
  }
  while (reader.read_line(line)) {
    if (line.empty()) return true;
    const size_t colon = line.find(':');
    if (colon == std::string::npos) continue;
    const std::string key = to_lower_ascii(trim_ascii(line.substr(0, colon)));
    const std::string val = trim_ascii(line.substr(colon + 1));
    if (key == "content-length") {
      try {
        headers.content_length = std::stoll(val);
      } catch (...) {
      }
    } else if (key == "transfer-encoding" && to_lower_ascii(val).find("chunked") != std::string::npos) {
      headers.chunked = true;
    }
  }
  return false;
}

bool read_http_body(BufferedSocketReader& reader, const HttpHeaders& headers, std::string& out_body) {
  out_body.clear();
  if (headers.chunked) {
    std::string size_line;
    for (;;) {
      if (!reader.read_line(size_line)) return false;
      const size_t semi = size_line.find(';');
      if (semi != std::string::npos) size_line.resize(semi);
      size_line = trim_ascii(size_line);
      if (size_line.empty()) continue;
      size_t chunk_sz = 0;
      try {
        chunk_sz = std::stoull(size_line, nullptr, 16);
      } catch (...) {
        return false;
      }
      if (chunk_sz == 0) {
        std::string trailer;
        while (reader.read_line(trailer) && !trailer.empty()) {
        }
        return true;
      }
      std::string piece;
      if (!reader.read_exact(chunk_sz, piece)) return false;
      out_body.append(piece);
      std::string crlf;
      reader.read_line(crlf);
    }
  }
  if (headers.content_length >= 0) {
    return reader.read_exact(static_cast<size_t>(headers.content_length), out_body);
  }
  return reader.read_to_eof(out_body);
}

// Reads a stream of lines from either raw or chunked HTTP/1.1 response body.
class HttpLineStream {
 public:
  HttpLineStream(BufferedSocketReader& reader, const HttpHeaders& headers)
      : reader_(reader), headers_(headers) {}

  bool next_line(std::string& out_line) {
    out_line.clear();
    for (;;) {
      const size_t pos = pending_.find('\n');
      if (pos != std::string::npos) {
        out_line = pending_.substr(0, pos);
        pending_.erase(0, pos + 1);
        if (!out_line.empty() && out_line.back() == '\r') out_line.pop_back();
        return true;
      }
      if (eof_) {
        if (!pending_.empty()) {
          out_line = std::move(pending_);
          pending_.clear();
          if (!out_line.empty() && out_line.back() == '\r') out_line.pop_back();
          return true;
        }
        return false;
      }
      if (!pull_more()) {
        eof_ = true;
      }
    }
  }

 private:
  bool pull_more() {
    if (headers_.chunked) {
      std::string size_line;
      for (;;) {
        if (!reader_.read_line(size_line)) return false;
        const size_t semi = size_line.find(';');
        if (semi != std::string::npos) size_line.resize(semi);
        size_line = trim_ascii(size_line);
        if (!size_line.empty()) break;
      }
      size_t chunk_sz = 0;
      try {
        chunk_sz = std::stoull(size_line, nullptr, 16);
      } catch (...) {
        return false;
      }
      if (chunk_sz == 0) {
        std::string trailer;
        while (reader_.read_line(trailer) && !trailer.empty()) {
        }
        return false;
      }
      std::string piece;
      if (!reader_.read_exact(chunk_sz, piece)) return false;
      pending_.append(piece);
      std::string crlf;
      reader_.read_line(crlf);
      return true;
    }

    if (headers_.content_length >= 0) {
      if (bytes_read_ >= headers_.content_length) return false;
      const int64_t left = headers_.content_length - bytes_read_;
      const size_t want = static_cast<size_t>(std::min<int64_t>(left, 4096));
      std::string piece;
      if (!reader_.read_exact(want, piece)) return false;
      bytes_read_ += static_cast<int64_t>(piece.size());
      pending_.append(piece);
      return !piece.empty();
    }

    std::string line;
    if (!reader_.read_line(line)) return false;
    pending_.append(line);
    pending_.push_back('\n');
    return true;
  }

  BufferedSocketReader& reader_;
  const HttpHeaders& headers_;
  std::string pending_;
  int64_t bytes_read_ = 0;
  bool eof_ = false;
};

bool is_valid_hex_64(const std::string& s) {
  if (s.size() != 64) return false;
  for (unsigned char c : s) {
    const bool ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
    if (!ok) return false;
  }
  return true;
}

SocketGuard open_verified_connection(const std::string& voice_home, int port, DWORD timeout_ms, std::string& err) {
  const auto control_path = std::filesystem::path(utf8_to_wide(voice_home)) / L"control";
  std::string raw_key;
  if (!read_file_utf8(control_path, raw_key)) {
    err = "Control token missing";
    return {};
  }
  const std::string key = trim_ascii(raw_key);
  if (!is_valid_hex_64(key)) {
    err = "Invalid HachiMic control token length";
    return {};
  }

  SOCKET raw_sock = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  if (raw_sock == INVALID_SOCKET) {
    err = "socket() failed";
    return {};
  }
  SocketGuard sock(raw_sock);
  setsockopt(sock.sock, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char*>(&timeout_ms), sizeof(timeout_ms));
  setsockopt(sock.sock, SOL_SOCKET, SO_SNDTIMEO, reinterpret_cast<const char*>(&timeout_ms), sizeof(timeout_ms));

  sockaddr_in addr{};
  addr.sin_family = AF_INET;
  addr.sin_port = htons(static_cast<u_short>(port));
  inet_pton(AF_INET, kLoopbackHost, &addr.sin_addr);
  if (connect(sock.sock, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0) {
    err = "connect() to 127.0.0.1:" + std::to_string(port) + " failed";
    return {};
  }

  sockaddr_in local_addr{};
  int local_len = sizeof(local_addr);
  if (getsockname(sock.sock, reinterpret_cast<sockaddr*>(&local_addr), &local_len) != 0) {
    err = "getsockname() failed";
    return {};
  }
  const int local_port = ntohs(local_addr.sin_port);

  std::string nonce;
  if (!random_hex_nonce(32, nonce)) {
    err = "BCryptGenRandom failed";
    return {};
  }

  const std::string req =
      "GET /api/instance HTTP/1.1\r\n"
      "Host: 127.0.0.1:" + std::to_string(port) + "\r\n"
      "X-Voice-Studio: 1\r\n"
      "X-Voice-Challenge: " + nonce + "\r\n"
      "Connection: keep-alive\r\n\r\n";
  if (!send_all(sock.sock, req)) {
    err = "Failed sending /api/instance challenge";
    return {};
  }

  BufferedSocketReader reader(sock.sock);
  HttpHeaders headers;
  if (!read_http_headers(reader, headers)) {
    err = "Failed reading /api/instance response headers";
    return {};
  }
  std::string body;
  if (!read_http_body(reader, headers, body)) {
    err = "Failed reading /api/instance response body";
    return {};
  }
  if (headers.status_code != 200 || body.size() != 64) {
    err = "Instance verification failed (" + std::to_string(headers.status_code) + ")";
    return {};
  }

  const std::string dir_norm = absolute_normalized_path(voice_home, true);
  const std::string message = "HachiMic/1 " + std::to_string(port) + " " +
                              std::to_string(local_port) + " " + nonce + " " + dir_norm;
  std::string expected;
  if (!hmac_sha256_hex(key, message, expected)) {
    err = "HMAC-SHA256 computation failed";
    return {};
  }
  if (!constant_time_equals(body, expected)) {
    err = "Instance proof mismatch";
    return {};
  }
  return sock;
}

std::string read_active_profile(const std::string& voice_home) {
  const auto settings_path = std::filesystem::path(utf8_to_wide(voice_home)) / L"settings.json";
  std::string raw;
  if (!read_file_utf8(settings_path, raw)) return "cuda-06";
  try {
    const auto parsed = nlohmann::json::parse(raw);
    if (parsed.is_object() && parsed.contains("profile") && parsed["profile"].is_string()) {
      return parsed["profile"].get<std::string>();
    }
  } catch (...) {
  }
  return "cuda-06";
}

bool speak_payload(const nlohmann::json& payload, const std::string& debug_log, bool debug_enabled, std::string& err) {
  const std::string text = trim_ascii(payload.value("text", ""));
  if (text.empty()) return true;

  std::string voice = trim_ascii(payload.value("voice", "kimi"));
  if (voice.empty()) voice = "kimi";
  std::string voice_home = trim_ascii(payload.value("voiceHome", ""));
  if (voice_home.empty()) voice_home = resolve_default_voice_home();
  const int port = payload.contains("voicePort") && payload["voicePort"].is_number()
                       ? payload["voicePort"].get<int>()
                       : 8794;
  const bool streaming_pref = payload.value("streamingPlayback", true);

  const auto control_path = std::filesystem::path(utf8_to_wide(voice_home)) / L"control";
  std::error_code ec;
  if (!std::filesystem::is_regular_file(control_path, ec)) {
    append_log("skip: control file missing", debug_log, debug_enabled);
    return true;
  }

  const std::string profile = read_active_profile(voice_home);
  const bool use_stream = (profile != "cpu-06") && streaming_pref;

  // 1. Submit transient render
  SocketGuard render_sock = open_verified_connection(voice_home, port, 10000, err);
  if (render_sock.sock == INVALID_SOCKET) return false;

  const nlohmann::json req_json = {
      {"voice", voice},
      {"text", text},
      {"speed", 1},
      {"temporary", true},
      {"stream_preview", use_stream},
      {"skip_asr", true},
  };
  const std::string req_body = req_json.dump();
  const std::string render_req =
      "POST /api/render HTTP/1.1\r\n"
      "Host: 127.0.0.1:" + std::to_string(port) + "\r\n"
      "X-Voice-Studio: 1\r\n"
      "Content-Type: application/json\r\n"
      "Content-Length: " + std::to_string(req_body.size()) + "\r\n"
      "Connection: close\r\n\r\n" +
      req_body;
  if (!send_all(render_sock.sock, render_req)) {
    err = "Failed sending /api/render";
    return false;
  }

  std::string job_id;
  {
    BufferedSocketReader reader(render_sock.sock);
    HttpHeaders headers;
    if (!read_http_headers(reader, headers)) {
      err = "Failed reading /api/render headers";
      return false;
    }
    std::string body;
    if (!read_http_body(reader, headers, body)) {
      err = "Failed reading /api/render body";
      return false;
    }
    if (headers.status_code != 200) {
      err = "/api/render HTTP " + std::to_string(headers.status_code) + ": " + body;
      return false;
    }
    const auto job = nlohmann::json::parse(body);
    job_id = job.value("id", "");
    if (job_id.empty()) {
      err = "Missing job id from /api/render";
      return false;
    }
  }
  render_sock.close();

  // 2. Stream PCM directly through StreamPlayer
  SocketGuard stream_sock = open_verified_connection(voice_home, port, 90000, err);
  if (stream_sock.sock == INVALID_SOCKET) return false;

  const std::string stream_req =
      "GET /api/stream/" + job_id + " HTTP/1.1\r\n"
      "Host: 127.0.0.1:" + std::to_string(port) + "\r\n"
      "X-Voice-Studio: 1\r\n"
      "Connection: close\r\n\r\n";
  if (!send_all(stream_sock.sock, stream_req)) {
    err = "Failed sending /api/stream";
    return false;
  }

  BufferedSocketReader stream_reader(stream_sock.sock);
  HttpHeaders stream_headers;
  if (!read_http_headers(stream_reader, stream_headers)) {
    err = "Failed reading /api/stream headers";
    return false;
  }
  if (stream_headers.status_code != 200) {
    std::string err_body;
    read_http_body(stream_reader, stream_headers, err_body);
    err = "/api/stream HTTP " + std::to_string(stream_headers.status_code) + ": " + err_body;
    return false;
  }

  StreamPlayer player;
  if (!player.start(job_id, 24000, &err)) {
    return false;
  }

  bool started = true;
  int chunks = 0;
  nlohmann::json summary = nullptr;
  HttpLineStream lines(stream_reader, stream_headers);
  std::string line;
  while (lines.next_line(line)) {
    const std::string trimmed = trim_ascii(line);
    if (trimmed.empty()) continue;
    nlohmann::json obj;
    try {
      obj = nlohmann::json::parse(trimmed);
    } catch (...) {
      continue;
    }
    if (obj.contains("pcm") && obj["pcm"].is_string()) {
      const std::string pcm = obj["pcm"].get<std::string>();
      if (!pcm.empty()) {
        std::string perr;
        if (!player.push_chunk_b64(job_id, pcm, &perr)) {
          if (started) player.abort(job_id, false);
          err = perr;
          return false;
        }
        ++chunks;
      }
    } else if (obj.contains("state")) {
      summary = obj;
    }
  }

  if (summary.is_object() && summary.value("state", "") == "done") {
    player.end(job_id, false);
    started = false;
    const auto result = summary.contains("result") && summary["result"].is_object()
                            ? summary["result"]
                            : nlohmann::json::object();
    append_log(
        "ok: profile=" + profile +
            " delivery=" + result.value("delivery", "") +
            " chunks=" + std::to_string(chunks) +
            " first_ms=" + (result.contains("first_ms") ? result["first_ms"].dump() : "-") +
            " infer_ms=" + (result.contains("infer_ms") ? result["infer_ms"].dump() : "-") +
            " duration=" + (result.contains("duration") ? result["duration"].dump() : "-") +
            " text=" + text,
        debug_log,
        debug_enabled);
    return true;
  }

  if (started) player.abort(job_id, false);
  err = "Render ended unexpectedly: " + summary.dump();
  return false;
}

}  // namespace

int run_hook_speak(int argc, wchar_t** argv) {
  const bool debug_enabled = (get_env_utf8("HACHIMIC_HOOK_DEBUG") == "1");
  std::string debug_log;
  nlohmann::json payload;

  const std::string b64_env = trim_ascii(get_env_utf8("HACHIMIC_HOOK_PAYLOAD_B64"));
  if (!b64_env.empty()) {
    std::vector<uint8_t> raw;
    if (!base64_decode(b64_env, raw)) {
      append_log("error decoding env base64 payload", debug_log, debug_enabled);
      return 1;
    }
    try {
      payload = nlohmann::json::parse(raw.begin(), raw.end());
      if (payload.is_object() && payload.contains("debugLog") && payload["debugLog"].is_string()) {
        debug_log = payload["debugLog"].get<std::string>();
      }
    } catch (const std::exception& exc) {
      append_log(std::string("error parsing env payload: ") + exc.what(), debug_log, debug_enabled);
      return 1;
    }
  } else if (argc >= 3 && argv[2] && *argv[2]) {
    const std::filesystem::path payload_path(argv[2]);
    std::string raw;
    const bool read_ok = read_file_utf8(payload_path, raw);
    std::error_code ec;
    std::filesystem::remove(payload_path, ec);
    if (!read_ok) {
      append_log("error reading payload file", debug_log, debug_enabled);
      return 1;
    }
    try {
      payload = nlohmann::json::parse(raw);
      if (payload.is_object() && payload.contains("debugLog") && payload["debugLog"].is_string()) {
        debug_log = payload["debugLog"].get<std::string>();
      }
    } catch (const std::exception& exc) {
      append_log(std::string("error parsing payload file: ") + exc.what(), debug_log, debug_enabled);
      return 1;
    }
  } else {
    return 0;
  }

  WsaGuard wsa;
  if (!wsa.ok) {
    append_log("WSAStartup failed", debug_log, debug_enabled);
    return 1;
  }

  std::string err;
  try {
    if (!speak_payload(payload, debug_log, debug_enabled, err)) {
      append_log("error speaking: " + err, debug_log, debug_enabled);
      return 1;
    }
  } catch (const std::exception& exc) {
    append_log(std::string("error speaking: ") + exc.what(), debug_log, debug_enabled);
    return 1;
  }
  return 0;
}

}  // namespace hachimic
