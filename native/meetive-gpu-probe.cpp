// Meetive Vulkan discovery helper. Uses the exact backend and device ordering
// linked into the bundled whisper-cli. No audio, model, or network is accessed.
#include "ggml-backend.h"
#include "ggml-vulkan.h"
#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <exception>
#include <string>

extern "C" bool meetive_vk_identity(int index, char * uuid, size_t length, uint32_t * vendor);

static std::string json_string(const char * value) {
    std::string result = "\"";
    if (value) {
        for (size_t i = 0; value[i] && i < 240; ++i) {
            const unsigned char ch = static_cast<unsigned char>(value[i]);
            if (ch == '"' || ch == '\\') { result += '\\'; result += ch; }
            else if (ch < 0x20) { char escaped[7]; std::snprintf(escaped, sizeof(escaped), "\\u%04x", ch); result += escaped; }
            else result += ch;
        }
    }
    return result + '"';
}

static void quiet_log(enum ggml_log_level, const char *, void *) {}

int main() {
    ggml_log_set(quiet_log, nullptr);
    try {
        ggml_backend_reg_t reg = ggml_backend_vk_reg();
        if (!reg) { std::puts("{\"devices\":[]}"); return 0; }
        const size_t count = std::min<size_t>(ggml_backend_reg_dev_count(reg), 16);
        std::string output = "{\"devices\":[";
        bool first = true;
        for (size_t i = 0; i < count; ++i) {
            auto * device = ggml_backend_reg_dev_get(reg, i);
            ggml_backend_dev_props props{};
            ggml_backend_dev_get_props(device, &props);
            if (props.type != GGML_BACKEND_DEVICE_TYPE_GPU && props.type != GGML_BACKEND_DEVICE_TYPE_IGPU) continue;
            char uuid[80]{};
            uint32_t vendor = 0;
            if (!meetive_vk_identity(static_cast<int>(i), uuid, sizeof(uuid), &vendor)) continue;
            const char * vendor_name = vendor == 0x8086 ? "Intel" : vendor == 0x10de ? "NVIDIA" : vendor == 0x1002 ? "AMD" : "Other";
            if (!first) output += ',';
            first = false;
            output += "{\"id\":" + json_string(uuid) + ",\"index\":" + std::to_string(i);
            output += ",\"name\":" + json_string(props.description) + ",\"vendor\":" + json_string(vendor_name);
            output += ",\"total_memory_bytes\":" + std::to_string(props.memory_total);
            output += ",\"free_memory_bytes\":" + std::to_string(std::min(props.memory_free, props.memory_total));
            output += ",\"integrated\":" + std::string(props.type == GGML_BACKEND_DEVICE_TYPE_IGPU ? "true" : "false") + '}';
        }
        output += "]}";
        std::puts(output.c_str());
        return 0;
    } catch (const std::exception &) {
        std::puts("{\"devices\":[],\"error\":\"VULKAN_UNAVAILABLE\"}");
        return 0;
    } catch (...) {
        std::puts("{\"devices\":[],\"error\":\"VULKAN_PROBE_FAILED\"}");
        return 1;
    }
}
