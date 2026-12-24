#include "stream_player.hpp"
#include "win_util.hpp"

#include <chrono>
#include <iostream>
#include <thread>

#include <nlohmann/json.hpp>

namespace hachimic {

StreamPlayer::~StreamPlayer() {
  close();
}

void StreamPlayer::reclaim_done() {
  if (!handle_ || pending_.empty()) return;
  std::vector<PendingBuffer> remaining;
  remaining.reserve(pending_.size());
  for (auto& item : pending_) {
    if (item.hdr->dwFlags & WHDR_DONE) {
      waveOutUnprepareHeader(handle_, item.hdr.get(), sizeof(WAVEHDR));
    } else {
      remaining.push_back(std::move(item));
    }
  }
  pending_ = std::move(remaining);
}

void StreamPlayer::close_handle(bool reset) {
  if (!handle_) {
    pending_.clear();
    current_id_.clear();
    has_active_id_ = false;
    total_bytes_ = 0;
    return;
  }
  if (reset) {
    waveOutReset(handle_);
  }
  const auto deadline = std::chrono::steady_clock::now() +
                        std::chrono::milliseconds(reset ? 2000 : 1000);
  while (!pending_.empty() && std::chrono::steady_clock::now() < deadline) {
    reclaim_done();
    if (!pending_.empty()) {
      std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
  }
  for (auto& item : pending_) {
    waveOutUnprepareHeader(handle_, item.hdr.get(), sizeof(WAVEHDR));
  }
  pending_.clear();
  waveOutClose(handle_);
  handle_ = nullptr;
  current_id_.clear();
  has_active_id_ = false;
  total_bytes_ = 0;
}

bool StreamPlayer::start(const std::string& job_id, int rate, std::string* err) {
  if (handle_) {
    close_handle(true);
  }
  rate_ = (rate > 0) ? rate : 24000;
  WAVEFORMATEX fmt{};
  fmt.wFormatTag = WAVE_FORMAT_PCM;
  fmt.nChannels = 1;
  fmt.nSamplesPerSec = static_cast<DWORD>(rate_);
  fmt.wBitsPerSample = 16;
  fmt.nBlockAlign = 2;
  fmt.nAvgBytesPerSec = static_cast<DWORD>(rate_ * 2);
  fmt.cbSize = 0;

  HWAVEOUT handle = nullptr;
  const MMRESULT res = waveOutOpen(&handle, WAVE_MAPPER, &fmt, 0, 0, CALLBACK_NULL);
  if (res != MMSYSERR_NOERROR) {
    if (err) *err = "waveOutOpen failed with code " + std::to_string(res);
    return false;
  }
  handle_ = handle;
  current_id_ = job_id;
  has_active_id_ = true;
  total_bytes_ = 0;
  pending_.clear();
  return true;
}

bool StreamPlayer::push_chunk_b64(const std::string& job_id, const std::string& b64_pcm, std::string* err) {
  std::vector<uint8_t> raw;
  if (!base64_decode(b64_pcm, raw)) {
    if (err) *err = "Invalid base64 PCM payload";
    return false;
  }
  return push_chunk_raw(job_id, raw.data(), raw.size(), err);
}

bool StreamPlayer::push_chunk_raw(const std::string& job_id, const uint8_t* data, size_t len, std::string* err) {
  if (!handle_ || (!job_id.empty() && has_active_id_ && current_id_ != job_id)) {
    if (err) *err = "No active playback stream for chunk";
    return false;
  }
  if (len % 2 == 1) --len;
  if (len == 0 || !data) return true;

  reclaim_done();

  PendingBuffer buf;
  buf.data.assign(data, data + len);
  buf.hdr = std::make_unique<WAVEHDR>();
  buf.hdr->lpData = reinterpret_cast<LPSTR>(buf.data.data());
  buf.hdr->dwBufferLength = static_cast<DWORD>(buf.data.size());
  buf.hdr->dwFlags = 0;

  MMRESULT res = waveOutPrepareHeader(handle_, buf.hdr.get(), sizeof(WAVEHDR));
  if (res != MMSYSERR_NOERROR) {
    if (err) *err = "waveOutPrepareHeader failed with code " + std::to_string(res);
    return false;
  }
  res = waveOutWrite(handle_, buf.hdr.get(), sizeof(WAVEHDR));
  if (res != MMSYSERR_NOERROR) {
    waveOutUnprepareHeader(handle_, buf.hdr.get(), sizeof(WAVEHDR));
    if (err) *err = "waveOutWrite failed with code " + std::to_string(res);
    return false;
  }
  total_bytes_ += len;
  pending_.push_back(std::move(buf));
  return true;
}

void StreamPlayer::end(const std::string& job_id, bool emit_event) {
  if (!handle_) {
    if (emit_event) {
      emit_json_line({{"event", "done"}, {"id", job_id}});
    }
    return;
  }
  const double audio_sec = static_cast<double>(total_bytes_) /
                           static_cast<double>(std::max(1, rate_ * 2));
  const auto wait_ms = static_cast<int64_t>((audio_sec + 15.0) * 1000.0);
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(wait_ms);
  while (!pending_.empty() && std::chrono::steady_clock::now() < deadline) {
    reclaim_done();
    if (!pending_.empty()) {
      std::this_thread::sleep_for(std::chrono::milliseconds(15));
    }
  }
  close_handle(!pending_.empty());
  if (emit_event) {
    emit_json_line({{"event", "done"}, {"id", job_id}});
  }
}

void StreamPlayer::abort(const std::string& job_id, bool emit_event) {
  close_handle(true);
  if (emit_event) {
    emit_json_line({{"event", "aborted"}, {"id", job_id}});
  }
}

void StreamPlayer::close() {
  close_handle(true);
}

int run_player_daemon() {
  StreamPlayer player;
  emit_json_line({{"event", "ready"}});

  std::string line;
  while (std::getline(std::cin, line)) {
    const std::string trimmed = trim_ascii(line);
    if (trimmed.empty()) continue;

    nlohmann::json job_id = nullptr;
    try {
      const auto msg = nlohmann::json::parse(trimmed);
      const std::string cmd = msg.value("cmd", "");
      if (msg.contains("id")) job_id = msg["id"];
      const std::string id_str = job_id.is_string()
                                     ? job_id.get<std::string>()
                                     : (job_id.is_number() ? job_id.dump() : "");

      std::string err;
      if (cmd == "start") {
        const int rate = msg.contains("rate") && msg["rate"].is_number() ? msg["rate"].get<int>() : 24000;
        if (!player.start(id_str, rate, &err)) {
          throw std::runtime_error(err);
        }
      } else if (cmd == "chunk") {
        const std::string pcm = msg.value("pcm", "");
        if (!player.push_chunk_b64(id_str, pcm, &err)) {
          throw std::runtime_error(err);
        }
      } else if (cmd == "end") {
        player.end(id_str, true);
      } else if (cmd == "abort") {
        player.abort(id_str, true);
      } else if (cmd == "quit") {
        break;
      } else {
        emit_json_line({{"event", "error"}, {"id", job_id}, {"error", "Unknown command: " + cmd}});
      }
    } catch (const std::exception& exc) {
      player.abort("", false);
      emit_json_line({{"event", "error"}, {"id", job_id}, {"error", exc.what()}});
    }
  }
  player.close();
  return 0;
}

}  // namespace hachimic
