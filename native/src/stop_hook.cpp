#include "stop_hook.hpp"
#include "win_util.hpp"

#include <windows.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cstdio>
#include <filesystem>
#include <fstream>
#include <regex>
#include <sstream>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include <nlohmann/json.hpp>

namespace hachimic {

namespace {

constexpr size_t kMaxBriefCharsZh = 42;
constexpr size_t kMaxBriefCharsEn = 140;
constexpr int kStdinTimeoutMs = 1500;
constexpr size_t kMaxStateEntries = 100;

void debug_log(bool enabled, const std::string& msg) {
  if (!enabled) return;
  const std::string line = "[hachimic-stop-hook] " + msg + "\n";
  std::fwrite(line.data(), 1, line.size(), stderr);
  std::fflush(stderr);
}

void finish_hook() {
  std::fwrite("{}\n", 1, 3, stdout);
  std::fflush(stdout);
}

std::string base64_encode(const std::string& input) {
  static constexpr char kChars[] =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  std::string out;
  out.reserve(((input.size() + 2) / 3) * 4);
  uint32_t val = 0;
  int valb = -6;
  for (unsigned char c : input) {
    val = (val << 8) + c;
    valb += 8;
    while (valb >= 0) {
      out.push_back(kChars[(val >> valb) & 0x3F]);
      valb -= 6;
    }
  }
  if (valb > -6) out.push_back(kChars[((val << 8) >> (valb + 8)) & 0x3F]);
  while (out.size() % 4) out.push_back('=');
  return out;
}

std::string read_stdin_with_timeout(int timeout_ms) {
  std::string result;
  std::atomic<bool> done{false};
  std::thread reader([&]() {
    std::string buf;
    char tmp[4096];
    const HANDLE h_in = GetStdHandle(STD_INPUT_HANDLE);
    if (h_in == INVALID_HANDLE_VALUE || h_in == nullptr) {
      done.store(true);
      return;
    }
    DWORD bytes_read = 0;
    while (ReadFile(h_in, tmp, sizeof(tmp), &bytes_read, nullptr) && bytes_read > 0) {
      buf.append(tmp, bytes_read);
    }
    result = std::move(buf);
    done.store(true);
  });

  const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeout_ms);
  while (!done.load() && std::chrono::steady_clock::now() < deadline) {
    std::this_thread::sleep_for(std::chrono::milliseconds(10));
  }
  if (done.load()) {
    reader.join();
    return result;
  }
  reader.detach();
  return {};
}

nlohmann::json parse_maybe_json(const nlohmann::json& val) {
  if (val.is_object()) return val;
  if (!val.is_string()) return nullptr;
  const std::string trimmed = trim_ascii(val.get<std::string>());
  if (trimmed.empty()) return nullptr;
  try {
    const auto parsed = nlohmann::json::parse(trimmed);
    return parsed.is_object() ? parsed : nlohmann::json(nullptr);
  } catch (...) {
    return nullptr;
  }
}

std::string unquote_json_scalar(const nlohmann::json& val) {
  if (!val.is_string()) return {};
  const std::string trimmed = trim_ascii(val.get<std::string>());
  if (trimmed.size() >= 2 && trimmed.front() == '"' && trimmed.back() == '"') {
    try {
      const auto parsed = nlohmann::json::parse(trimmed);
      return parsed.is_string() ? parsed.get<std::string>() : "";
    } catch (...) {
      return trimmed.substr(1, trimmed.size() - 2);
    }
  }
  return trimmed;
}

std::string collapse_whitespace(const std::string& input) {
  std::string out;
  out.reserve(input.size());
  bool prev_space = false;
  for (unsigned char c : input) {
    if (c == ' ' || c == '\t' || c == '\r' || c == '\n') {
      if (!prev_space && !out.empty()) {
        out.push_back(' ');
      }
      prev_space = true;
    } else {
      out.push_back(static_cast<char>(c));
      prev_space = false;
    }
  }
  while (!out.empty() && out.back() == ' ') out.pop_back();
  return out;
}

struct SpeakCall {
  bool called = false;
  std::string text;
  std::string kind = "conclusion";
  std::string voice;
};

SpeakCall extract_speak_brief_call(const nlohmann::json& step) {
  SpeakCall none;
  if (!step.is_object() || step.value("type", "") != "PLANNER_RESPONSE") return none;
  if (!step.contains("tool_calls") || !step["tool_calls"].is_array()) return none;

  for (const auto& call : step["tool_calls"]) {
    if (!call.is_object()) continue;
    const std::string name = call.value("name", "");
    nlohmann::json raw_args = nullptr;

    if (name.find("hachimic_speak_brief") != std::string::npos) {
      if (call.contains("args")) raw_args = parse_maybe_json(call["args"]);
      if (!raw_args.is_object() && call.contains("arguments")) raw_args = parse_maybe_json(call["arguments"]);
      if (!raw_args.is_object()) raw_args = nlohmann::json::object();
    } else if (name == "call_mcp_tool") {
      if (!call.contains("args") || !call["args"].is_object()) continue;
      const auto& args = call["args"];
      std::string tool_name;
      if (args.contains("ToolName")) tool_name = unquote_json_scalar(args["ToolName"]);
      else if (args.contains("toolName")) tool_name = unquote_json_scalar(args["toolName"]);
      if (tool_name.find("hachimic_speak_brief") == std::string::npos) continue;

      if (args.contains("Arguments")) raw_args = parse_maybe_json(args["Arguments"]);
      else if (args.contains("arguments")) raw_args = parse_maybe_json(args["arguments"]);
      if (!raw_args.is_object()) raw_args = nlohmann::json::object();
    } else {
      continue;
    }

    SpeakCall res;
    res.called = true;
    if (raw_args.contains("text") && raw_args["text"].is_string()) {
      res.text = collapse_whitespace(raw_args["text"].get<std::string>());
    }
    if (raw_args.contains("kind") && raw_args["kind"].is_string() &&
        raw_args["kind"].get<std::string>() == "question") {
      res.kind = "question";
    }
    if (raw_args.contains("voice") && raw_args["voice"].is_string()) {
      const std::string v = trim_ascii(raw_args["voice"].get<std::string>());
      if (is_valid_voice_id(v)) res.voice = v;
    }
    return res;
  }
  return none;
}

bool step_called_ask_question(const nlohmann::json& step) {
  if (!step.is_object() || step.value("type", "") != "PLANNER_RESPONSE") return false;
  if (!step.contains("tool_calls") || !step["tool_calls"].is_array()) return false;
  for (const auto& call : step["tool_calls"]) {
    if (call.is_object() && call.value("name", "") == "ask_question") return true;
  }
  return false;
}

std::string strip_fenced_code_blocks(const std::string& input) {
  std::string out;
  out.reserve(input.size());
  size_t pos = 0;
  while (pos < input.size()) {
    const size_t open = input.find("```", pos);
    if (open == std::string::npos) {
      out.append(input, pos, std::string::npos);
      break;
    }
    out.append(input, pos, open - pos);
    const size_t close = input.find("```", open + 3);
    if (close == std::string::npos) {
      out.push_back(' ');
      break;
    }
    out.push_back(' ');
    pos = close + 3;
  }
  return out;
}

std::string strip_inline_code(const std::string& input) {
  std::string out;
  out.reserve(input.size());
  size_t pos = 0;
  while (pos < input.size()) {
    const size_t open = input.find('`', pos);
    if (open == std::string::npos) {
      out.append(input, pos, std::string::npos);
      break;
    }
    out.append(input, pos, open - pos);
    const size_t close = input.find('`', open + 1);
    if (close == std::string::npos) {
      out.append(input, open, std::string::npos);
      break;
    }
    const std::string inner = input.substr(open + 1, close - open - 1);
    const bool looks_like_path = (inner.find('\\') != std::string::npos ||
                                  inner.find('/') != std::string::npos ||
                                  inner.find(':') != std::string::npos);
    if (looks_like_path || inner.size() > 24) {
      out.push_back(' ');
    } else {
      out.append(inner);
    }
    pos = close + 1;
  }
  return out;
}

std::string convert_markdown_links(const std::string& input) {
  static const std::regex kLinkRe(
      R"(\[([^\]]+)\]\((?:https?://|file:///|sidecar://|conversation://)[^)]+\))");
  static const std::regex kUrlRe(
      R"((?:https?://|file:///|sidecar://|conversation://)\S+)");
  std::string s = std::regex_replace(input, kLinkRe, "$1");
  s = std::regex_replace(s, kUrlRe, " ");
  return s;
}

bool is_cjk(char32_t cp) {
  return (cp >= 0x4E00 && cp <= 0x9FA5);
}

bool is_alnum_or_cjk(char32_t cp) {
  return is_cjk(cp) || (cp >= 'a' && cp <= 'z') || (cp >= 'A' && cp <= 'Z') ||
         (cp >= '0' && cp <= '9');
}

bool is_sentence_delim(char32_t cp) {
  return cp == U'。' || cp == U'！' || cp == U'？' || cp == U'!' || cp == U'?' ||
         cp == U'；' || cp == U';' || cp == U'\n';
}

bool is_trim_punct_start(char32_t cp) {
  return cp == U' ' || cp == U'\t' || cp == U':' || cp == U'：' || cp == U',' ||
         cp == U'，' || cp == U'、' || cp == U'.' || cp == U'。';
}

bool is_trim_punct_end(char32_t cp) {
  return cp == U' ' || cp == U'\t' || cp == U':' || cp == U'：' || cp == U',' ||
         cp == U'，' || cp == U'、';
}

bool is_line_rule_or_sep(const std::string& line) {
  size_t non_space = 0;
  bool all_rule = true;
  bool all_sep = true;
  for (unsigned char c : line) {
    if (c == ' ' || c == '\t') continue;
    ++non_space;
    if (!(c == '-' || c == '*' || c == '_')) all_rule = false;
    if (!(c == '|' || c == ':' || c == '-')) all_sep = false;
  }
  return non_space >= 3 && (all_rule || all_sep);
}

std::string strip_line_prefix(const std::string& line) {
  size_t i = 0;
  size_t spaces = 0;
  while (i < line.size() && line[i] == ' ' && spaces < 3) {
    ++i;
    ++spaces;
  }
  // Heading: #{1,6}\s+
  if (i < line.size() && line[i] == '#') {
    size_t j = i;
    while (j < line.size() && line[j] == '#' && j - i < 6) ++j;
    if (j < line.size() && (line[j] == ' ' || line[j] == '\t')) {
      while (j < line.size() && (line[j] == ' ' || line[j] == '\t')) ++j;
      return line.substr(j);
    }
  }
  // Blockquote / bullet
  if (i < line.size() && (line[i] == '>' || line[i] == '-' || line[i] == '*' || line[i] == '+')) {
    if (i + 1 < line.size() && (line[i + 1] == ' ' || line[i + 1] == '\t')) {
      size_t j = i + 1;
      while (j < line.size() && (line[j] == ' ' || line[j] == '\t')) ++j;
      return line.substr(j);
    }
  }
  // Ordered list: \d+\.\s+
  if (i < line.size() && line[i] >= '0' && line[i] <= '9') {
    size_t j = i;
    while (j < line.size() && line[j] >= '0' && line[j] <= '9') ++j;
    if (j < line.size() && line[j] == '.' && j + 1 < line.size() &&
        (line[j + 1] == ' ' || line[j + 1] == '\t')) {
      ++j;
      while (j < line.size() && (line[j] == ' ' || line[j] == '\t')) ++j;
      return line.substr(j);
    }
  }
  return line;
}

std::string extract_spoken_brief(const std::string& markdown) {
  std::string s = strip_fenced_code_blocks(markdown);
  s = convert_markdown_links(s);
  s = strip_inline_code(s);

  // Process line-by-line for Markdown structural tokens.
  std::string cleaned;
  cleaned.reserve(s.size());
  std::istringstream iss(s);
  std::string line;
  while (std::getline(iss, line)) {
    if (!line.empty() && line.back() == '\r') line.pop_back();
    if (is_line_rule_or_sep(line)) {
      cleaned.push_back('\n');
      continue;
    }
    line = strip_line_prefix(line);
    for (char& ch : line) {
      if (ch == '*' || ch == '_' || ch == '~' || ch == '|' || ch == '#' || ch == '>') {
        ch = ' ';
      }
    }
    // Collapse horizontal spaces.
    std::string norm;
    bool prev_sp = false;
    for (unsigned char c : line) {
      if (c == ' ' || c == '\t') {
        if (!prev_sp && !norm.empty()) norm.push_back(' ');
        prev_sp = true;
      } else {
        norm.push_back(static_cast<char>(c));
        prev_sp = false;
      }
    }
    while (!norm.empty() && norm.back() == ' ') norm.pop_back();
    cleaned.append(norm);
    cleaned.push_back('\n');
  }

  const auto cps = utf8_to_codepoints(cleaned);
  size_t cjk_count = 0;
  size_t latin_count = 0;
  std::vector<std::vector<char32_t>> sentences;
  std::vector<char32_t> cur;

  auto flush_sentence = [&]() {
    size_t l = 0;
    while (l < cur.size() && is_trim_punct_start(cur[l])) ++l;
    size_t r = cur.size();
    while (r > l && is_trim_punct_end(cur[r - 1])) --r;
    if (r - l >= 2) {
      bool has_content = false;
      for (size_t k = l; k < r; ++k) {
        if (is_alnum_or_cjk(cur[k])) {
          has_content = true;
          break;
        }
      }
      if (has_content) {
        sentences.emplace_back(cur.begin() + static_cast<ptrdiff_t>(l),
                               cur.begin() + static_cast<ptrdiff_t>(r));
      }
    }
    cur.clear();
  };

  for (char32_t cp : cps) {
    if (is_cjk(cp)) ++cjk_count;
    else if ((cp >= 'a' && cp <= 'z') || (cp >= 'A' && cp <= 'Z')) ++latin_count;

    if (is_sentence_delim(cp)) {
      flush_sentence();
    } else {
      cur.push_back(cp);
    }
  }
  flush_sentence();

  if (sentences.empty()) return {};

  const bool is_english = latin_count > cjk_count;
  const size_t max_chars = is_english ? kMaxBriefCharsEn : kMaxBriefCharsZh;
  const size_t min_first = is_english ? 28 : 14;
  const std::string joiner = is_english ? ", " : "，";
  const std::string period = is_english ? "." : "。";

  std::vector<char32_t> brief = sentences[0];
  if (brief.size() < min_first && sentences.size() >= 2) {
    const auto j_cps = utf8_to_codepoints(joiner);
    brief.insert(brief.end(), j_cps.begin(), j_cps.end());
    brief.insert(brief.end(), sentences[1].begin(), sentences[1].end());
  }

  if (brief.size() > max_chars) {
    brief.resize(max_chars);
    while (!brief.empty() && (brief.back() == U'，' || brief.back() == U',' ||
                              brief.back() == U'、' || brief.back() == U' ')) {
      brief.pop_back();
    }
    const auto p_cps = utf8_to_codepoints(period);
    brief.insert(brief.end(), p_cps.begin(), p_cps.end());
  } else {
    const char32_t last = brief.back();
    if (last != U'。' && last != U'！' && last != U'？' && last != U'!' &&
        last != U'?' && last != U'.') {
      const auto p_cps = utf8_to_codepoints(period);
      brief.insert(brief.end(), p_cps.begin(), p_cps.end());
    }
  }

  return (brief.size() >= 2) ? codepoints_to_utf8(brief) : std::string{};
}

// Ordered list preserves recency so capping to kMaxStateEntries drops the oldest entries.
std::vector<std::pair<std::string, std::string>> read_state(const std::filesystem::path& state_path) {
  std::vector<std::pair<std::string, std::string>> out;
  std::string raw;
  if (!read_file_utf8(state_path, raw)) return out;
  try {
    const auto parsed = nlohmann::json::parse(raw);
    if (!parsed.is_object()) return out;
    for (auto it = parsed.begin(); it != parsed.end(); ++it) {
      if (it.value().is_string()) {
        out.emplace_back(it.key(), it.value().get<std::string>());
      }
    }
  } catch (...) {
  }
  return out;
}

void write_state(const std::filesystem::path& state_path,
                 std::vector<std::pair<std::string, std::string>>& entries,
                 const std::string& conv_id,
                 const std::string& step_key) {
  auto it = std::find_if(entries.begin(), entries.end(),
                         [&](const auto& p) { return p.first == conv_id; });
  if (it != entries.end()) {
    entries.erase(it);
  }
  entries.emplace_back(conv_id, step_key);
  if (entries.size() > kMaxStateEntries) {
    entries.erase(entries.begin(), entries.begin() + static_cast<ptrdiff_t>(entries.size() - kMaxStateEntries));
  }
  nlohmann::json obj = nlohmann::json::object();
  for (const auto& [k, v] : entries) {
    obj[k] = v;
  }
  write_json_atomic(state_path, obj);
}

std::vector<nlohmann::json> parse_transcript(const std::string& transcript_path) {
  std::vector<nlohmann::json> steps;
  if (transcript_path.empty()) return steps;
  const std::filesystem::path p(utf8_to_wide(transcript_path));
  std::string raw;
  if (!read_file_utf8(p, raw)) return steps;
  std::istringstream iss(raw);
  std::string line;
  while (std::getline(iss, line)) {
    const std::string trimmed = trim_ascii(line);
    if (trimmed.empty()) continue;
    try {
      auto obj = nlohmann::json::parse(trimmed);
      if (obj.is_object()) steps.push_back(std::move(obj));
    } catch (...) {
    }
  }
  return steps;
}

bool spawn_detached_hook_speak(const std::string& payload_b64, DWORD& out_pid) {
  const auto exe = get_exe_path();
  if (exe.empty()) return false;

  SetEnvironmentVariableW(L"HACHIMIC_HOOK_PAYLOAD_B64", utf8_to_wide(payload_b64).c_str());

  std::wstring cmdline = L"\"" + exe.wstring() + L"\" hook-speak";
  STARTUPINFOW si{};
  si.cb = sizeof(si);
  PROCESS_INFORMATION pi{};
  const DWORD flags = CREATE_NO_WINDOW | DETACHED_PROCESS;
  const BOOL ok = CreateProcessW(
      exe.c_str(),
      cmdline.data(),
      nullptr,
      nullptr,
      FALSE,
      flags,
      nullptr,
      nullptr,
      &si,
      &pi);
  if (!ok) return false;
  out_pid = pi.dwProcessId;
  CloseHandle(pi.hThread);
  CloseHandle(pi.hProcess);
  return true;
}

}  // namespace

int run_stop_hook() {
  const bool dry_run = (get_env_utf8("HACHIMIC_HOOK_DRY_RUN") == "1");
  const bool dbg = dry_run || (get_env_utf8("HACHIMIC_HOOK_DEBUG") == "1");

  const std::string raw_input = read_stdin_with_timeout(kStdinTimeoutMs);
  if (trim_ascii(raw_input).empty()) {
    debug_log(dbg, "skip: empty stdin");
    finish_hook();
    return 0;
  }

  nlohmann::json payload;
  try {
    payload = nlohmann::json::parse(raw_input);
  } catch (...) {
    debug_log(dbg, "skip: invalid stdin JSON");
    finish_hook();
    return 0;
  }
  if (!payload.is_object()) {
    debug_log(dbg, "skip: invalid stdin JSON");
    finish_hook();
    return 0;
  }

  const std::string reason = payload.value("terminationReason", "");
  if (!reason.empty() && reason != "NO_TOOL_CALL") {
    debug_log(dbg, "skip: terminationReason=" + reason);
    finish_hook();
    return 0;
  }

  const auto data_dir = get_data_dir();
  const auto cfg = load_plugin_config(data_dir);
  if (!cfg.enabled) {
    debug_log(dbg, "skip: plugin disabled in config.json");
    finish_hook();
    return 0;
  }

  const auto control_path = std::filesystem::path(utf8_to_wide(cfg.voice_home)) / L"control";
  std::error_code ec;
  if (!std::filesystem::is_regular_file(control_path, ec)) {
    debug_log(dbg, "skip: HachiMic control file missing");
    finish_hook();
    return 0;
  }

  const std::string transcript_path = payload.value("transcriptPath", "");
  const auto steps = parse_transcript(transcript_path);
  if (steps.empty()) {
    debug_log(dbg, "skip: empty or missing transcript");
    finish_hook();
    return 0;
  }

  int64_t last_user_idx = -1;
  for (int64_t i = static_cast<int64_t>(steps.size()) - 1; i >= 0; --i) {
    const auto& st = steps[static_cast<size_t>(i)];
    if (st.value("type", "") == "USER_INPUT" || st.value("source", "") == "USER_EXPLICIT") {
      last_user_idx = i;
      break;
    }
  }
  if (last_user_idx == -1) {
    debug_log(dbg, "skip: subagent");
    finish_hook();
    return 0;
  }

  int64_t segment_start = last_user_idx;
  for (size_t i = static_cast<size_t>(last_user_idx + 1); i < steps.size(); ++i) {
    if (step_called_ask_question(steps[i])) {
      segment_start = static_cast<int64_t>(i);
    }
  }

  const bool defer_conclusion = (cfg.briefing_mode == "hook_only" || cfg.speak_timing == "after_text");
  SpeakCall deferred_speak;
  const nlohmann::json* last_reply = nullptr;
  for (size_t i = static_cast<size_t>(segment_start + 1); i < steps.size(); ++i) {
    const auto& st = steps[i];
    const auto speak_call = extract_speak_brief_call(st);
    if (speak_call.called) {
      if (!defer_conclusion || speak_call.kind == "question") {
        debug_log(dbg, "skip: already spoke via hachimic_speak_brief");
        finish_hook();
        return 0;
      }
      deferred_speak = speak_call;
    }
    if (st.value("type", "") == "PLANNER_RESPONSE" && st.contains("content") && st["content"].is_string()) {
      if (!trim_ascii(st["content"].get<std::string>()).empty()) {
        last_reply = &st;
      }
    }
  }

  if (!last_reply) {
    debug_log(dbg, "skip: no assistant text reply after last user input");
    finish_hook();
    return 0;
  }

  const std::string reply_content = (*last_reply)["content"].get<std::string>();
  std::string conv_id = payload.value("conversationId", "");
  if (conv_id.empty()) conv_id = !transcript_path.empty() ? transcript_path : "unknown";

  std::string step_key;
  if (last_reply->contains("step_index") && !(*last_reply)["step_index"].is_null()) {
    step_key = (*last_reply)["step_index"].dump();
  } else if (last_reply->contains("created_at") && !(*last_reply)["created_at"].is_null()) {
    step_key = (*last_reply)["created_at"].dump();
  } else {
    step_key = std::to_string(reply_content.size());
  }

  const auto state_path = data_dir / L"stop-hook-state.json";
  auto state_entries = read_state(state_path);
  for (const auto& [k, v] : state_entries) {
    if (k == conv_id && v == step_key) {
      debug_log(dbg, "skip: duplicate step " + conv_id + ":" + step_key);
      finish_hook();
      return 0;
    }
  }

  std::string brief;
  std::string voice = cfg.default_voice;
  if (deferred_speak.called && !deferred_speak.text.empty()) {
    brief = deferred_speak.text;
    if (!deferred_speak.voice.empty()) voice = deferred_speak.voice;
    debug_log(dbg, "using deferred AI brief: voice=" + voice + " text=" + brief);
  } else {
    brief = extract_spoken_brief(reply_content);
  }
  if (brief.empty()) {
    debug_log(dbg, "skip: extracted brief too short");
    finish_hook();
    return 0;
  }

  write_state(state_path, state_entries, conv_id, step_key);

  if (dry_run) {
    debug_log(dbg, "dry-run: would speak voice=" + voice + " text=" + brief);
    finish_hook();
    return 0;
  }

  nlohmann::json speak_payload = {
      {"text", brief},
      {"voice", voice},
      {"voiceHome", cfg.voice_home},
      {"voicePort", cfg.voice_port},
      {"streamingPlayback", cfg.streaming_playback},
  };
  const std::string dbg_log_path = get_env_utf8("HACHIMIC_HOOK_DEBUG_LOG");
  if (!dbg_log_path.empty()) {
    speak_payload["debugLog"] = dbg_log_path;
  }
  const std::string b64 = base64_encode(speak_payload.dump());

  DWORD pid = 0;
  if (spawn_detached_hook_speak(b64, pid)) {
    debug_log(dbg, "spawned: pid=" + std::to_string(pid) + " text=" + brief);
  } else {
    debug_log(dbg, "error: failed to spawn hook-speak");
  }
  finish_hook();
  return 0;
}

}  // namespace hachimic
