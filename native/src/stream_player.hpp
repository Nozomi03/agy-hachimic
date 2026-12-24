#pragma once

#include <windows.h>
#include <mmsystem.h>

#include <cstdint>
#include <memory>
#include <string>
#include <vector>

namespace hachimic {

class StreamPlayer {
 public:
  StreamPlayer() = default;
  ~StreamPlayer();

  StreamPlayer(const StreamPlayer&) = delete;
  StreamPlayer& operator=(const StreamPlayer&) = delete;

  bool start(const std::string& job_id, int rate = 24000, std::string* err = nullptr);
  bool push_chunk_b64(const std::string& job_id, const std::string& b64_pcm, std::string* err = nullptr);
  bool push_chunk_raw(const std::string& job_id, const uint8_t* data, size_t len, std::string* err = nullptr);
  void end(const std::string& job_id, bool emit_event = true);
  void abort(const std::string& job_id, bool emit_event = true);
  void close();

 private:
  struct PendingBuffer {
    std::vector<uint8_t> data;
    std::unique_ptr<WAVEHDR> hdr;
  };

  void reclaim_done();
  void close_handle(bool reset);

  HWAVEOUT handle_ = nullptr;
  std::string current_id_;
  bool has_active_id_ = false;
  int rate_ = 24000;
  size_t total_bytes_ = 0;
  std::vector<PendingBuffer> pending_;
};

int run_player_daemon();

}  // namespace hachimic
