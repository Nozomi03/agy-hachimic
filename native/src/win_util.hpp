#pragma once

#include <cstdint>
#include <filesystem>
#include <mutex>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

namespace hachimic {

struct PluginConfig {
  bool enabled = true;
  std::string briefing_mode = "ai";    // "ai" | "hook_only"
  std::string speak_timing = "async";  // "async" | "after_text"
  std::string voice_home;
  int voice_port = 8794;
  std::string default_voice = "kimi";
  bool streaming_playback = true;
};

std::wstring utf8_to_wide(const std::string& utf8);
std::string wide_to_utf8(const std::wstring& wide);

std::string get_env_utf8(const char* name);
std::filesystem::path get_exe_path();
std::filesystem::path get_exe_dir();
std::filesystem::path get_data_dir();

std::string resolve_default_voice_home();
PluginConfig load_plugin_config(const std::filesystem::path& data_dir);

bool is_valid_voice_id(const std::string& voice_id);
std::string to_lower_ascii(std::string s);
std::string trim_ascii(const std::string& s);

bool base64_decode(const std::string& input, std::vector<uint8_t>& out);
std::string hex_encode(const uint8_t* data, size_t len);
bool constant_time_equals(const std::string& a, const std::string& b);

bool read_file_bytes(const std::filesystem::path& path, std::vector<uint8_t>& out);
bool read_file_utf8(const std::filesystem::path& path, std::string& out);
bool write_json_atomic(const std::filesystem::path& path, const nlohmann::json& value);

std::string absolute_normalized_path(const std::string& p, bool lowercase_on_win32);

void emit_json_line(const nlohmann::json& payload, std::mutex& out_mutex);
void emit_json_line(const nlohmann::json& payload);

// Splits a UTF-8 string into Unicode code points (invalid bytes skipped safely).
std::vector<char32_t> utf8_to_codepoints(const std::string& s);
std::string codepoints_to_utf8(const std::vector<char32_t>& cps, size_t start = 0, size_t count = std::string::npos);

}  // namespace hachimic
