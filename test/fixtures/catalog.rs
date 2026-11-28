// 模拟上游 catalog.rs 的测试夹具：只保留解析器认识的形状。
// 用途：node scripts/upstream-sync.mjs --offline test/fixtures/catalog.rs --dry-run
pub enum Lane { OPENCODE_ZEN, KILO_FREE, CLINE }

pub fn builtin_catalog() -> Vec<ModelRow> {
    vec![
        ("beam-free", Lane::OPENCODE_ZEN, 1048576, 131072, false, true),
        ("cat-jam-free", Lane::OPENCODE_ZEN, 1000000, 131072, false, true),
        ("nemotron-3-ultra-free", Lane::OPENCODE_ZEN, 1000000, 131072, false, true),
        ("nemotron-3.5-lightning-free", Lane::OPENCODE_ZEN, 262144, 262144, false, true),
        ("flint-40b-free", Lane::OPENCODE_ZEN, 262144, 65536, false, true),
        ("deepseek-v4.1-flash-free", Lane::OPENCODE_ZEN, 262144, 65536, false, true),
        ("glm-5.3-flash-free", Lane::OPENCODE_ZEN, 204800, 131072, false, true),
        ("mimo-v2.6-flash-free", Lane::OPENCODE_ZEN, 262144, 65536, false, true),
        ("nemotron-3.5-super-vl-free", Lane::OPENCODE_ZEN, 262144, 65536, true, true),
        ("big-pickle", Lane::OPENCODE_ZEN, 200000, 32000, false, true),
        ("kilo-auto/free", Lane::KILO_FREE, 256000, 65536, true, true),
        ("reflection/beam-free", Lane::KILO_FREE, 1048576, 131072, false, true),
        ("nvidia/nemotron-3.5-super-vl:free", Lane::KILO_FREE, 1000000, 65536, true, true),
        ("nvidia/nemotron-3-ultra-550b-a55b:free", Lane::KILO_FREE, 1000000, 65536, false, true),
        ("nvidia/nemotron-3-super-120b-a12b:free", Lane::KILO_FREE, 262144, 65536, false, true),
        ("nvidia/nemotron-3.5-lightning:free", Lane::KILO_FREE, 1000000, 65536, false, true),
        ("cohere/north-mini-code:free", Lane::KILO_FREE, 256000, 65536, false, true),
        ("poolside/laguna-s-2.1:free", Lane::KILO_FREE, 262144, 65536, false, true),
        ("dots-studio/dots-3-note-preview:free", Lane::KILO_FREE, 512000, 65536, true, true),
        ("recursive/flint-v1.0:free", Lane::KILO_FREE, 262144, 65536, false, true),
        ("xingchen-agi/xing4.0-29b-a4b:free", Lane::KILO_FREE, 262144, 65536, false, true),
        ("stealth/glyph-cluster", Lane::KILO_FREE, 256000, 65536, false, true),
        ("openrouter/free", Lane::KILO_FREE, 200000, 65536, false, true),
        ("z-ai/glm-5.3-flash", Lane::CLINE, 204800, 131072, false, true),
        ("cline-free/deepseek-v4.1-flash", Lane::CLINE, 1000000, 65536, false, true),
        ("cline-free/mimo-v2.6-flash", Lane::CLINE, 262144, 65536, false, true),
        ("cline-free/muse-spark-1.3-contributor", Lane::CLINE, 262144, 65536, true, true),
        ("cline-free/solar-pro4", Lane::CLINE, 131072, 32768, false, true),
        ("poolside/laguna-s-2.1:free", Lane::CLINE, 262144, 65536, false, true),
    ]
}