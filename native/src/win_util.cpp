#include "win_util.hpp"

#include <windows.h>

#include <algorithm>
#include <array>
#include <cctype>
#include <chrono>
#include <fstream>
#include <iostream>
#include <sstream>

namespace hachimic {

namespace {

std::mutex g_stdout_mutex;

int parse_port(const nlohmann::json& val, int fallback) {
  int parsed = fallback;
  try {
    if (val.is_number_integer()) {
      parsed = val.get<int>();
    } else if (val.is_string()) {
      const auto s = trim_ascii(val.get<std::string>());
      if (!s.empty()) parsed = std::stoi(s);
    }
  } catch (...) {
    return fallback;
  }
  return (parsed >= 1 && parsed <= 65535) ? parsed : fallback;
}

int parse_port_str(const std::string& s, int fallback) {
  const auto trimmed = trim_ascii(s);
  if (trimmed.empty()) return fallback;
  try {
    const int parsed = std::stoi(trimmed);
    return (parsed >= 1 && parsed <= 65535) ? parsed : fallback;
  } catch (...) {
    return fallback;
  }
}

std::filesystem::path path_from_utf8(const std::string& p) {
  return std::filesystem::path(utf8_to_wide(p));
}

std::string path_to_utf8(const std::filesystem::path& p) {
  return wide_to_utf8(p.wstring());
}

}  // namespace

std::wstring utf8_to_wide(const std::string& utf8) {
  if (utf8.empty()) return {};
  const int needed = MultiByteToWideChar(
      CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()), nullptr, 0);
  if (needed <= 0) return {};
  std::wstring out(static_cast<size_t>(needed), L'\0');
  MultiByteToWideChar(
      CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()), out.data(), needed);
  return out;
}

std::string wide_to_utf8(const std::wstring& wide) {
  if (wide.empty()) return {};
  const int needed = WideCharToMultiByte(
      CP_UTF8, 0, wide.data(), static_cast<int>(wide.size()), nullptr, 0, nullptr, nullptr);
  if (needed <= 0) return {};
  std::string out(static_cast<size_t>(needed), '\0');
  WideCharToMultiByte(
      CP_UTF8, 0, wide.data(), static_cast<int>(wide.size()), out.data(), needed, nullptr, nullptr);
  return out;
}

std::string get_env_utf8(const char* name) {
  if (!name || !*name) return {};
  const std::wstring wname = utf8_to_wide(name);
  const DWORD needed = GetEnvironmentVariableW(wname.c_str(), nullptr, 0);
  if (needed == 0) return {};
  std::wstring buf(static_cast<size_t>(needed), L'\0');
  const DWORD written = GetEnvironmentVariableW(wname.c_str(), buf.data(), needed);
  if (written == 0) return {};
  buf.resize(written);
  return wide_to_utf8(buf);
}

std::filesystem::path get_exe_path() {
  std::wstring buf(MAX_PATH, L'\0');
  for (;;) {
    const DWORD len = GetModuleFileNameW(nullptr, buf.data(), static_cast<DWORD>(buf.size()));
    if (len == 0) return {};
    if (len < buf.size() - 1) {
      buf.resize(len);
      return std::filesystem::path(buf);
    }
    buf.resize(buf.size() * 2);
  }
}

std::filesystem::path get_exe_dir() {
  const auto exe = get_exe_path();
  return exe.empty() ? std::filesystem::current_path() : exe.parent_path();
}

std::filesystem::path get_data_dir() {
  const std::string env_dir = trim_ascii(get_env_utf8("PLUGIN_DATA"));
  if (!env_dir.empty() && env_dir.find("${PLUGIN_DATA}") == std::string::npos) {
    return path_from_utf8(env_dir);
  }
  return std::filesystem::weakly_canonical(get_exe_dir() / L".." / L".data");
}

std::string resolve_default_voice_home() {
  const std::string override_dir = trim_ascii(get_env_utf8("VOICE_HOME"));
  if (!override_dir.empty()) {
    return absolute_normalized_path(override_dir, false);
  }
  std::string parent_str = trim_ascii(get_env_utf8("LOCALAPPDATA"));
  if (parent_str.empty()) {
    const std::string home = trim_ascii(get_env_utf8("USERPROFILE"));
    if (!home.empty()) {
      parent_str = path_to_utf8(path_from_utf8(home) / L"AppData" / L"Local");
    }
  }
  if (parent_str.empty()) {
    return {};
  }
  const std::filesystem::path parent = path_from_utf8(parent_str);
  const std::filesystem::path legacy = parent / L"Voice Studio";
  std::error_code ec;
  if (std::filesystem::is_regular_file(legacy / L"settings.json", ec) ||
      std::filesystem::is_directory(legacy / L"voices", ec)) {
    return absolute_normalized_path(path_to_utf8(legacy), false);
  }
  return absolute_normalized_path(path_to_utf8(parent / L"HachiMic"), false);
}

bool is_valid_voice_id(const std::string& voice_id) {
  if (voice_id.empty() || voice_id.size() > 64) return false;
  for (unsigned char c : voice_id) {
    const bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                    (c >= '0' && c <= '9') || c == '_' || c == '-';
    if (!ok) return false;
  }
  return true;
}

std::string to_lower_ascii(std::string s) {
  for (char& c : s) {
    if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
  }
  return s;
}

std::string trim_ascii(const std::string& s) {
  size_t start = 0;
  while (start < s.size() && std::isspace(static_cast<unsigned char>(s[start]))) {
    ++start;
  }
  size_t end = s.size();
  while (end > start && std::isspace(static_cast<unsigned char>(s[end - 1]))) {
    --end;
  }
  return s.substr(start, end - start);
}

PluginConfig load_plugin_config(const std::filesystem::path& data_dir) {
  PluginConfig cfg;
  cfg.voice_home = resolve_default_voice_home();
  cfg.voice_port = parse_port_str(get_env_utf8("VOICE_PORT"), 8794);
  const std::string env_voice = trim_ascii(get_env_utf8("HACHIMIC_DEFAULT_VOICE"));
  cfg.default_voice = is_valid_voice_id(env_voice) ? env_voice : "kimi";

  const auto cfg_path = data_dir / L"config.json";
  std::string raw;
  if (!read_file_utf8(cfg_path, raw)) {
    return cfg;
  }
  // Strip UTF-8 BOM if present.
  if (raw.size() >= 3 && static_cast<unsigned char>(raw[0]) == 0xEF &&
      static_cast<unsigned char>(raw[1]) == 0xBB &&
      static_cast<unsigned char>(raw[2]) == 0xBF) {
    raw.erase(0, 3);
  }
  try {
    const auto parsed = nlohmann::json::parse(raw);
    if (!parsed.is_object()) return cfg;

    if (parsed.contains("enabled") && parsed["enabled"].is_boolean()) {
      cfg.enabled = parsed["enabled"].get<bool>();
    }
    if (parsed.contains("briefingMode") && parsed["briefingMode"].is_string()) {
      cfg.briefing_mode = (parsed["briefingMode"].get<std::string>() == "hook_only") ? "hook_only" : "ai";
    }
    if (parsed.contains("speakTiming") && parsed["speakTiming"].is_string()) {
      cfg.speak_timing = (parsed["speakTiming"].get<std::string>() == "after_text") ? "after_text" : "async";
    }
    if (parsed.contains("voiceHome") && parsed["voiceHome"].is_string()) {
      const auto vh = trim_ascii(parsed["voiceHome"].get<std::string>());
      if (!vh.empty()) cfg.voice_home = vh;
    }
    if (parsed.contains("voicePort")) {
      cfg.voice_port = parse_port(parsed["voicePort"], cfg.voice_port);
    }
    if (parsed.contains("defaultVoice") && parsed["defaultVoice"].is_string()) {
      const auto v = trim_ascii(parsed["defaultVoice"].get<std::string>());
      if (is_valid_voice_id(v)) cfg.default_voice = v;
    }
    if (parsed.contains("streamingPlayback") && parsed["streamingPlayback"].is_boolean()) {
      cfg.streaming_playback = parsed["streamingPlayback"].get<bool>();
    }
  } catch (...) {
    // Keep defaults on malformed config.
  }
  return cfg;
}

bool base64_decode(const std::string& input, std::vector<uint8_t>& out) {
  static constexpr std::array<int8_t, 256> kTable = []() {
    std::array<int8_t, 256> t{};
    t.fill(-1);
    for (int i = 0; i < 26; ++i) {
      t['A' + i] = static_cast<int8_t>(i);
      t['a' + i] = static_cast<int8_t>(26 + i);
    }
    for (int i = 0; i < 10; ++i) {
      t['0' + i] = static_cast<int8_t>(52 + i);
    }
    t['+'] = 62;
    t['/'] = 63;
    t['-'] = 62;  // URL-safe tolerance
    t['_'] = 63;
    return t;
  }();

  out.clear();
  out.reserve((input.size() * 3) / 4 + 4);

  uint32_t acc = 0;
  int bits = -8;
  for (unsigned char c : input) {
    if (c == '=' || std::isspace(c)) {
      if (c == '=') break;
      continue;
    }
    const int8_t val = kTable[c];
    if (val < 0) return false;
    acc = (acc << 6) | static_cast<uint32_t>(val);
    bits += 6;
    if (bits >= 0) {
      out.push_back(static_cast<uint8_t>((acc >> bits) & 0xFF));
      bits -= 8;
    }
  }
  return true;
}

std::string hex_encode(const uint8_t* data, size_t len) {
  static constexpr char kHex[] = "0123456789abcdef";
  std::string out;
  out.reserve(len * 2);
  for (size_t i = 0; i < len; ++i) {
    out.push_back(kHex[(data[i] >> 4) & 0xF]);
    out.push_back(kHex[data[i] & 0xF]);
  }
  return out;
}

bool constant_time_equals(const std::string& a, const std::string& b) {
  if (a.size() != b.size()) return false;
  unsigned char diff = 0;
  for (size_t i = 0; i < a.size(); ++i) {
    diff |= static_cast<unsigned char>(a[i] ^ b[i]);
  }
  return diff == 0;
}

bool read_file_bytes(const std::filesystem::path& path, std::vector<uint8_t>& out) {
  out.clear();
  std::ifstream ifs(path, std::ios::binary | std::ios::ate);
  if (!ifs) return false;
  const auto sz = ifs.tellg();
  if (sz < 0) return false;
  out.resize(static_cast<size_t>(sz));
  ifs.seekg(0, std::ios::beg);
  if (!out.empty()) {
    ifs.read(reinterpret_cast<char*>(out.data()), static_cast<std::streamsize>(out.size()));
    if (!ifs) return false;
  }
  return true;
}

bool read_file_utf8(const std::filesystem::path& path, std::string& out) {
  std::vector<uint8_t> bytes;
  if (!read_file_bytes(path, bytes)) return false;
  out.assign(reinterpret_cast<const char*>(bytes.data()), bytes.size());
  return true;
}

bool write_json_atomic(const std::filesystem::path& path, const nlohmann::json& value) {
  try {
    const auto parent = path.parent_path();
    std::error_code ec;
    if (!parent.empty()) {
      std::filesystem::create_directories(parent, ec);
    }
    const auto now_ms = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
    const auto tmp_name = path.filename().wstring() + L"." +
                          std::to_wstring(GetCurrentProcessId()) + L"." +
                          std::to_wstring(now_ms) + L".tmp";
    const auto tmp_path = parent / tmp_name;

    {
      std::ofstream ofs(tmp_path, std::ios::binary | std::ios::trunc);
      if (!ofs) return false;
      const std::string text = value.dump(-1, ' ', false, nlohmann::json::error_handler_t::replace) + "\n";
      ofs.write(text.data(), static_cast<std::streamsize>(text.size()));
      ofs.flush();
      if (!ofs) {
        std::filesystem::remove(tmp_path, ec);
        return false;
      }
    }

    if (!MoveFileExW(tmp_path.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
      std::filesystem::remove(tmp_path, ec);
      return false;
    }
    return true;
  } catch (...) {
    return false;
  }
}

std::string absolute_normalized_path(const std::string& p, bool lowercase_on_win32) {
  if (p.empty()) return {};
  const std::wstring wp = utf8_to_wide(p);
  const DWORD needed = GetFullPathNameW(wp.c_str(), 0, nullptr, nullptr);
  std::wstring resolved;
  if (needed > 0) {
    resolved.resize(needed);
    const DWORD written = GetFullPathNameW(wp.c_str(), needed, resolved.data(), nullptr);
    if (written > 0 && written < needed) {
      resolved.resize(written);
    } else {
      resolved = wp;
    }
  } else {
    resolved = wp;
  }
  while (resolved.size() > 3 && (resolved.back() == L'\\' || resolved.back() == L'/')) {
    resolved.pop_back();
  }
  if (lowercase_on_win32) {
    CharLowerBuffW(resolved.data(), static_cast<DWORD>(resolved.size()));
  }
  return wide_to_utf8(resolved);
}

void emit_json_line(const nlohmann::json& payload, std::mutex& out_mutex) {
  std::lock_guard<std::mutex> lock(out_mutex);
  const std::string line = payload.dump(-1, ' ', false, nlohmann::json::error_handler_t::replace) + "\n";
  std::fwrite(line.data(), 1, line.size(), stdout);
  std::fflush(stdout);
}

void emit_json_line(const nlohmann::json& payload) {
  emit_json_line(payload, g_stdout_mutex);
}

std::vector<char32_t> utf8_to_codepoints(const std::string& s) {
  std::vector<char32_t> out;
  out.reserve(s.size());
  size_t i = 0;
  while (i < s.size()) {
    const uint8_t b0 = static_cast<uint8_t>(s[i]);
    if (b0 < 0x80) {
      out.push_back(static_cast<char32_t>(b0));
      ++i;
    } else if ((b0 & 0xE0) == 0xC0 && i + 1 < s.size()) {
      const uint8_t b1 = static_cast<uint8_t>(s[i + 1]);
      if ((b1 & 0xC0) == 0x80) {
        out.push_back(((b0 & 0x1F) << 6) | (b1 & 0x3F));
        i += 2;
      } else {
        ++i;
      }
    } else if ((b0 & 0xF0) == 0xE0 && i + 2 < s.size()) {
      const uint8_t b1 = static_cast<uint8_t>(s[i + 1]);
      const uint8_t b2 = static_cast<uint8_t>(s[i + 2]);
      if ((b1 & 0xC0) == 0x80 && (b2 & 0xC0) == 0x80) {
        out.push_back(((b0 & 0x0F) << 12) | ((b1 & 0x3F) << 6) | (b2 & 0x3F));
        i += 3;
      } else {
        ++i;
      }
    } else if ((b0 & 0xF8) == 0xF0 && i + 3 < s.size()) {
      const uint8_t b1 = static_cast<uint8_t>(s[i + 1]);
      const uint8_t b2 = static_cast<uint8_t>(s[i + 2]);
      const uint8_t b3 = static_cast<uint8_t>(s[i + 3]);
      if ((b1 & 0xC0) == 0x80 && (b2 & 0xC0) == 0x80 && (b3 & 0xC0) == 0x80) {
        out.push_back(((b0 & 0x07) << 18) | ((b1 & 0x3F) << 12) | ((b2 & 0x3F) << 6) | (b3 & 0x3F));
        i += 4;
      } else {
        ++i;
      }
    } else {
      ++i;
    }
  }
  return out;
}

std::string codepoints_to_utf8(const std::vector<char32_t>& cps, size_t start, size_t count) {
  std::string out;
  const size_t end = (count == std::string::npos || start + count > cps.size()) ? cps.size() : start + count;
  out.reserve((end > start ? end - start : 0) * 2);
  for (size_t i = start; i < end; ++i) {
    const char32_t cp = cps[i];
    if (cp <= 0x7F) {
      out.push_back(static_cast<char>(cp));
    } else if (cp <= 0x7FF) {
      out.push_back(static_cast<char>(0xC0 | ((cp >> 6) & 0x1F)));
      out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
    } else if (cp <= 0xFFFF) {
      out.push_back(static_cast<char>(0xE0 | ((cp >> 12) & 0x0F)));
      out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
      out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
    } else if (cp <= 0x10FFFF) {
      out.push_back(static_cast<char>(0xF0 | ((cp >> 18) & 0x07)));
      out.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
      out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
      out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
    }
  }
  return out;
}

}  // namespace hachimic
