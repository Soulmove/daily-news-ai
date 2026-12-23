"""Curated Daily Tech Pulse (科技圈每日总结) builder for MirrorBrief v3.3.0.

Produces `data/tech_daily.json` (schema v1.1): a strictly tech-only, deduplicated,
chronological breakthrough timeline with accurate earliest-reported timestamps,
China vs Global region tags (`region: "china" | "global"`), crisp "who launched /
achieved what" headlines, and hover-to-expand specs & breakthrough significance.
"""

from __future__ import annotations

from datetime import datetime, timedelta
import hashlib
from pathlib import Path
import re
from typing import Any, Dict, List, Optional, Set, Tuple
from urllib.parse import urlparse

from .gemini_pool import call_gemini_json, collect_api_key_slots
from .manifest import atomic_write_json, load_json_if_exists
from .time_utils import now_shanghai, parse_iso_datetime, to_iso_shanghai

SCHEMA_VERSION = "1.2"
_EMOJI_RE = re.compile(r"[\U0001F300-\U0001FAFF\u2600-\u27BF\uFE0F\u200D]+")

_TECH_ALLOW_RE = re.compile(
    r"(?:"
    r"\b(?:gpt|chatgpt|openai|claude|anthropic|gemini|deepmind|gemma|genie|veo|sora|codex|"
    r"deepseek|mistral|qwen|glm|kimi|llama|meta\s*ai|grok|xai|muse|sakana|minimax|hunyuan|ernie|"
    r"doubao|seedance|llm|agent|agents|mcp|vllm|sglang|ollama|rag|agi|"
    r"spacex|starship|starlink|blue\s*origin|nasa|falcon\s*9|booster|landspace|"
    r"figure|optimus|unitree|robotics|humanoid|"
    r"nvidia|tsmc|amd|intel|qualcomm|broadcom|asml|tpu|gpu|npu|hbm|cuda|blackwell|rubin|smic|cambricon|"
    r"neuralink|quantum|open[\s-]?source|github|hugging\s*face|apple\s*intelligence|sdk|cli|api)\b|"
    r"大模型|智能体|开源|算力|芯片|半导体|光刻|量子|脑机|星舰|星链|火箭|助推器|塔臂|一塔双捕|"
    r"宇树|人形机器人|具身智能|模型发布|权重|推理|多模态|编程智能体|千问|混元|文心|豆包|智谱|月之暗面|蓝箭|逆矩阵"
    r")",
    re.I,
)

_TECH_RELEASE_VERB_RE = re.compile(
    r"(?:发布|公布|推出|上线|开源|放出|升级|试飞|入轨|回收|接住|双捕|捕获|释放|突破|亮相|内测|公测|登顶|接入|支持|"
    r"launch(?:es|ed)?|release(?:s|d)?|unveil(?:s|ed)?|open[\s-]?source(?:s|d)?|introduc(?:e|es|ed)|"
    r"announc(?:e|es|ed)|ship(?:s|ped)?|deploy(?:s|ed)?|upgrade(?:s|d)?|catch(?:es)?|orbit|breakthrough|integrat(?:e|es|ed))",
    re.I,
)

_FINANCE_NOISE_RE = re.compile(
    r"(?:股价|涨停|跌停|暴涨|暴跌|重挫|跳水|市值蒸发|市值突破|财报|季报|营收|净利润|每股收益|"
    r"回购|分红|ipo|募资|发行价|灰市|降息|加息|美联储|fomc|cpi|gdp|非农|关税|油价|金价|现货黄金|"
    r"etf|a股|沪指|深成指|创业板|科创50|美股收评|午盘|尾盘|涨跌|主力资金|北向资金|"
    r"起诉|诉讼|法院|反垄断|裁员|离职|挖角|辞职|诈骗|优惠券|促销|黑五|买赠|购车|演唱会|手游|"
    r"stock\s+price|shares\s+(?:surge|plunge|jump|fall|drop)|earnings\s+beat|dividend|buyback|lawsuit|layoff)",
    re.I,
)

_ROUNDUP_NOISE_RE = re.compile(
    r"(?:早报|早餐|晚报|午报|热搜|收评|跑分曝光|外观曝光|渲染图曝光|"
    r"行业协会.*全力支持|高管已近.*CEO|观察[｜|]|评论[｜|]|"
    r"国台办|民进党|外交部|吐槽|回应.*设厂|出卖.*利益|政策支持.*创业|发放.*补贴|抱怨|批评|"
    r"早知道|晨报|日报|周报|要闻汇总|资讯速递)",
    re.I,
)

_MINOR_SDK_PATCH_RE = re.compile(
    r"^\[GitHub Release\]\s*.*SDK\s*发布\s*v\d+\.(?:[1-9]\d*\.[1-9]\d*|0\.[1-9]\d*)$",
    re.I,
)

_KNOWN_ENTITIES: Tuple[Tuple[str, re.Pattern[str]], ...] = (
    ("OpenAI", re.compile(r"\b(?:openai|chatgpt|gpt-\d|gpt-live|sora|codex|skydive)\b", re.I)),
    ("Google", re.compile(r"\b(?:google|deepmind|gemini|gemma|genie|veo|alphafold|alphaevolve)\b|谷歌", re.I)),
    ("Anthropic", re.compile(r"\b(?:anthropic|claude)\b", re.I)),
    ("SpaceX", re.compile(r"\b(?:spacex|starship|starlink|falcon\s*9)\b|星舰|星链|塔臂|一塔双捕", re.I)),
    ("DeepSeek", re.compile(r"\bdeepseek\b|深度求索", re.I)),
    ("Meta", re.compile(r"\b(?:meta\s*ai|llama|muse\s+glimmer)\b", re.I)),
    ("Mistral", re.compile(r"\bmistral\b|codestral", re.I)),
    ("Sakana", re.compile(r"\bsakana\b", re.I)),
    ("xAI", re.compile(r"\b(?:xai|grok|colossus)\b", re.I)),
    ("Figure", re.compile(r"\bfigure\b", re.I)),
    ("Unitree", re.compile(r"\bunitree\b|宇树", re.I)),
    ("Tesla", re.compile(r"\b(?:tesla|optimus)\b|特斯拉", re.I)),
    ("NVIDIA", re.compile(r"\b(?:nvidia|nemotron|cosmos|blackwell|rubin|alpamayo)\b|英伟达", re.I)),
    ("TSMC", re.compile(r"\btsmc\b|台积电", re.I)),
    ("AMD", re.compile(r"\bamd\b", re.I)),
    ("Intel", re.compile(r"\bintel\b|英特尔", re.I)),
    ("Qwen", re.compile(r"\bqwen\b|千问|通义", re.I)),
    ("Alibaba", re.compile(r"\balibaba\b|阿里", re.I)),
    ("Ant", re.compile(r"\bant\s+group\b|蚂蚁|逆矩阵", re.I)),
    ("Zhipu", re.compile(r"\b(?:zhipu|glm-\d)\b|智谱", re.I)),
    ("Kimi", re.compile(r"\b(?:kimi|moonshot)\b|月之暗面", re.I)),
    ("MiniMax", re.compile(r"\b(?:minimax|hailuo)\b|海螺", re.I)),
    ("ByteDance", re.compile(r"\b(?:bytedance|doubao|seedance|ui-tars)\b|字节|豆包", re.I)),
    ("Tencent", re.compile(r"\b(?:tencent|hunyuan|hy4)\b|腾讯|混元", re.I)),
    ("Baidu", re.compile(r"\b(?:baidu|ernie)\b|百度|文心", re.I)),
    ("Huawei", re.compile(r"\b(?:huawei|pangu|openpangu|ascend)\b|华为|盘古|昇腾", re.I)),
    ("Xiaomi", re.compile(r"\bxiaomi\b|小米", re.I)),
    ("DJI", re.compile(r"\bdji\b|大疆", re.I)),
    ("SMIC", re.compile(r"\bsmic\b|中芯", re.I)),
    ("Cambricon", re.compile(r"\bcambricon\b|寒武纪", re.I)),
    ("SenseTime", re.compile(r"\bsensetime\b|商汤", re.I)),
    ("LandSpace", re.compile(r"\blandspace\b|蓝箭", re.I)),
    ("StepFun", re.compile(r"\bstepfun\b|阶跃星辰", re.I)),
    ("01.AI", re.compile(r"\b01\.ai\b|零一万物", re.I)),
    ("Apple", re.compile(r"\bapple\b|苹果", re.I)),
    ("Microsoft", re.compile(r"\bmicrosoft\b|微软|phi-\d", re.I)),
    ("Neuralink", re.compile(r"\bneuralink\b|脑机接口", re.I)),
    ("Blue Origin", re.compile(r"\bblue\s*origin\b|蓝色起源", re.I)),
    ("NASA", re.compile(r"\bnasa\b", re.I)),
)

_CHINA_ENTITIES = {
    "DeepSeek", "Qwen", "Zhipu", "Kimi", "MiniMax", "ByteDance", "Tencent",
    "Baidu", "Huawei", "Unitree", "Xiaomi", "DJI", "SenseTime", "Cambricon",
    "SMIC", "LandSpace", "Alibaba", "Ant", "StepFun", "01.AI",
}
_GLOBAL_ENTITIES = {
    "OpenAI", "Google", "Anthropic", "SpaceX", "Meta", "Mistral", "Sakana",
    "xAI", "Figure", "Tesla", "NVIDIA", "TSMC", "AMD", "Intel", "Apple",
    "Microsoft", "Neuralink", "Blue Origin", "NASA", "ASML", "Amazon",
    "Cohere", "Hugging Face", "Perplexity", "Cursor", "GitHub",
}
_CHINA_REGION_RE = re.compile(
    r"中国|国产|华为|昇腾|阿里|通义|千问|字节|豆包|腾讯|混元|百度|文心|智谱|月之暗面|"
    r"宇树|智元|小米|大疆|寒武纪|中芯|蓝箭|逆矩阵|蚂蚁|中科院|清华|北大|复旦|浙大|深度求索|"
    r"上海|北京|深圳|杭州|加速进化|佰维|"
    r"阶跃星辰|零一万物|商汤|旷视|海光|壁仞|摩尔线程|沐曦|长鑫|长江存储|"
    r"\b(?:deepseek|qwen|kimi|glm-\d|minimax|unitree|huawei|bytedance|tencent|baidu|xiaomi|alibaba|smic|cambricon|landspace|biwin|booster\s*robotics)\b",
    re.I,
)

_CONCEPT_GROUPS: Tuple[Tuple[str, str, re.Pattern[str]], ...] = (
    ("SpaceX", "starship_catch", re.compile(r"星舰|starship|塔臂|助推器|一塔双捕|双重捕获|双捕|回收", re.I)),
    ("xAI", "grok_imessage", re.compile(r"grok\s*bot.*imessage|imessage.*grok", re.I)),
    ("Anthropic", "claude_56", re.compile(r"claude\s+(?:opus|sonnet)\s+5\.6", re.I)),
    ("Anthropic", "claude_weblogin", re.compile(r"claude.*(?:自动登录|web\s*auto[\s-]?login)", re.I)),
)

_HIGHLIGHT_TOKEN_RE = re.compile(
    r"(?:「([^」]{2,32})」|"
    r"\b((?:GPT-\d+(?:\.\d+)?(?:\s+(?:Astra|Sol|Cyber|Mini|Turbo|Pro))?|GPT-Live-\d+(?:\.\d+)?|"
    r"Claude\s+(?:Opus|Sonnet|Haiku|Fable|Mythos)(?:\s+\d+(?:\.\d+)?)?|"
    r"Gemini\s+(?:Helium|Neon|Argon|Hydrogen|Carbon|Decision\s*\d+|Omni|\d+(?:\.\d+)?(?:\s+(?:Pro|Flash|Ultra))?)|"
    r"DeepSeek-[A-Za-z0-9.-]+|Mistral\s+\d+(?:\s+Flash)?|Muse\s+Glimmer(?:\s+\d+(?:\.\d+)?(?:\s+\d+B)?)?|"
    r"Sakana\s+Code|Qwen\d+(?:\.\d+)?(?:-[A-Za-z0-9]+)?|GLM-\d+(?:\.\d+)?|Kimi\s+K\d+(?:\.\d+)?|"
    r"Grok[\s-]*(?:Bot|\d+(?:\.\d+)?)|Llama[\s-]*\d+(?:\.\d+)?|Starship\s*\d*|Starlink\s*V?\d*|The\s+Loop|"
    r"PhysisSilicon|Skydive|Freefall|Optimus\s*\d*|Genie\s*\d+|DiffusionGemma|Veo\s*\d+|Sora\s*\d*|Alpamayo\s*\d+(?:\.\d+)?))\b)",
    re.I,
)

_DOMAIN_BREAKTHROUGH_FALLBACK_ZH = {
    "aerospace": "可复用航天发射与在轨回收工程的关键进展，点击原文查看任务参数。",
    "robotics": "具身智能与机器人规模化训练落地新节点，详情见原始技术来源。",
    "chips_hw": "算力硬件与芯片设计链路迭代突破，建议核查原文实测指标。",
    "science": "前沿科学计算与底层技术探索更新，点击原文阅读完整披露。",
    "agent_oss": "智能体工作流与开源工具生态新能力发布，点击原文查看文档。",
    "ai_model": "基础大模型能力或部署形态重要更新，点击原文核查完整基准。",
}
_DOMAIN_BREAKTHROUGH_FALLBACK_EN = {
    "aerospace": "Key milestone in reusable launch and orbital recovery; see primary source for mission telemetry.",
    "robotics": "New milestone in embodied AI and scalable robotics training; open source link for details.",
    "chips_hw": "Advancement in compute hardware or chip-design tooling; review primary source for specs.",
    "science": "Frontier scientific computing or research breakthrough; see linked source for details.",
    "agent_oss": "New agent workflow or open-source tooling release; open source link for documentation.",
    "ai_model": "Notable foundation-model capability or deployment update; check source for benchmarks.",
}

_VALID_DOMAINS = {"ai_model", "agent_oss", "aerospace", "robotics", "chips_hw", "science"}
_CJK_RE = re.compile(r"[\u4e00-\u9fff]")
_BEIJING_CLOCK_RE = re.compile(
    r"(?:北京时间\s*(?:\d{1,2}月\d{1,2}日)?\s*(凌晨|上午|早上|下午|晚上|晚间)?\s*(\d{1,2})[:：点时](\d{2})|"
    r"(凌晨)\s*(\d{1,2})[:：点时](\d{2}))"
)


def _strip_emoji(text: Any) -> str:
    return _EMOJI_RE.sub("", str(text or "")).strip()


def _clean_headline(raw: str) -> str:
    s = _strip_emoji(raw)
    s = re.sub(r"https?://\S+", "", s)
    s = re.sub(r"^(?:【[^】]{2,20}】\s*)+", "", s)
    s = re.sub(r"\s+(?:财联社|华尔街见闻|第一财经|证券时报|澎湃新闻|界面新闻|凤凰网|央视网|新浪财经|IT之家|36氪|量子位)$", "", s)
    s = re.sub(r"\s+", " ", s).strip(" ·|-—")
    return s


def _norm_url(url: str) -> str:
    u = str(url or "").strip()
    if not u:
        return ""
    try:
        p = urlparse(u)
        if not p.netloc:
            return ""
        return f"{p.netloc.lower().removeprefix('www.')}{p.path.rstrip('/')}".lower()
    except Exception:
        return u.lower().split("?")[0].rstrip("/")


def _token_set(text: str) -> Set[str]:
    low = _clean_headline(text).lower()
    latin = re.findall(r"[a-z0-9][a-z0-9.-]{1,}", low)
    cjk_chars = re.findall(r"[\u4e00-\u9fff]{2}", low)
    return set(latin + cjk_chars)


def _infer_entity(text: str) -> str:
    for name, pat in _KNOWN_ENTITIES:
        if pat.search(text):
            return name
    return "Tech"


def _infer_region(entity: str, text: str, hint: str = "") -> str:
    h = str(hint or "").strip().lower()
    if h in ("china", "cn", "国内"):
        return "china"
    if h in ("global", "overseas", "海外", "国外"):
        return "global"
    if entity in _CHINA_ENTITIES:
        return "china"
    if entity in _GLOBAL_ENTITIES:
        return "global"
    if _CHINA_REGION_RE.search(text or ""):
        return "china"
    return "global"


def _infer_domain(text: str) -> str:
    low = text.lower()
    if re.search(r"spacex|starship|starlink|blue\s*origin|nasa|falcon|landspace|星舰|星链|火箭|助推器|塔臂|一塔双捕|轨道", low):
        return "aerospace"
    if re.search(r"\bfigure\b|optimus|unitree|humanoid|robotics|the\s+loop|宇树|人形机器人|具身智能|机器人", low):
        return "robotics"
    if re.search(r"nvidia|tsmc|amd|intel|tpu|gpu|hbm|asml|cuda|blackwell|rubin|smic|cambricon|光刻|芯片|半导体|晶圆|算力集群", low):
        return "chips_hw"
    if re.search(r"neuralink|quantum|alphafold|protein|fusion|脑机|量子|核聚变|论文|科研|物理仿真", low):
        return "science"
    if re.search(r"agent|智能体|开源|open[\s-]?source|github|hugging\s*face|sdk|cli|api|codex|cursor|freefall|skydive|sakana\s+code|vllm|sglang|imessage", low):
        return "agent_oss"
    return "ai_model"


def _extract_highlight_token(text: str) -> str:
    m = _HIGHLIGHT_TOKEN_RE.search(text)
    if not m:
        return ""
    tok = (m.group(1) or m.group(2) or "").strip()
    return re.sub(r"\s+", " ", tok)[:32]


def _concept_group_key(entity: str, text: str) -> Optional[str]:
    for grp_ent, grp_key, pat in _CONCEPT_GROUPS:
        if (entity == grp_ent or not entity or entity == "Tech") and pat.search(text or ""):
            return f"{grp_ent}:{grp_key}"
    return None


def _is_tech_breakthrough(title: str, summary: str = "", *, from_ai_progress: bool = False) -> bool:
    clean_t = _clean_headline(title)
    if len(clean_t) < 6:
        return False
    if _ROUNDUP_NOISE_RE.search(clean_t) or _MINOR_SDK_PATCH_RE.search(clean_t):
        return False
    blob = f"{clean_t} {summary[:220]}"
    if _FINANCE_NOISE_RE.search(clean_t):
        if re.search(r"股价|涨停|跌停|暴涨|暴跌|重挫|市值|财报|季报|营收|回购|ipo|etf|a股|美股|降息|美联储|关税|油价|金价|起诉|裁员|离职|stock|shares|earnings|dividend|lawsuit|layoff", clean_t, re.I):
            return False
    if not _TECH_ALLOW_RE.search(blob):
        return False
    if from_ai_progress:
        return True
    return bool(_TECH_RELEASE_VERB_RE.search(blob))


def _candidate_urls(c: Dict[str, Any]) -> Set[str]:
    urls: Set[str] = set()
    su = _norm_url(str(c.get("source_url") or ""))
    if su:
        urls.add(su)
    for s in c.get("sources") or []:
        if isinstance(s, dict):
            nu = _norm_url(str(s.get("url") or ""))
            if nu:
                urls.add(nu)
    return urls


def _are_similar_candidates(a: Dict[str, Any], b: Dict[str, Any]) -> bool:
    # 1. Any overlapping normalized source URL merges immediately
    ua = _candidate_urls(a)
    ub = _candidate_urls(b)
    if ua and ub and (ua & ub):
        return True

    ta = _clean_headline(a.get("raw_title") or a.get("headline_zh") or "").lower()
    tb = _clean_headline(b.get("raw_title") or b.get("headline_zh") or "").lower()
    if not ta or not tb:
        return False
    if ta == tb or (len(ta) >= 12 and (ta in tb or tb in ta)):
        return True

    ea = str(a.get("entity") or "")
    eb = str(b.get("entity") or "")
    da = parse_iso_datetime(str(a.get("occurred_at") or ""))
    db = parse_iso_datetime(str(b.get("occurred_at") or ""))
    within_24h = da is None or db is None or abs((da - db).total_seconds()) <= 24 * 3600
    within_36h = da is None or db is None or abs((da - db).total_seconds()) <= 36 * 3600

    # 2. Concept group matching within 24h (e.g. SpaceX Starship double-catch across BBC/CNBC/Tencent)
    ga = _concept_group_key(ea, ta)
    gb = _concept_group_key(eb, tb)
    if ga and gb and ga == gb and within_24h:
        return True

    # 3. Same entity + exact same model/product token within 36h
    ha = _extract_highlight_token(a.get("raw_title") or a.get("headline_zh") or "").lower()
    hb = _extract_highlight_token(b.get("raw_title") or b.get("headline_zh") or "").lower()
    if ha and hb and ha == hb and len(ha) >= 4 and (ea == eb or not ea or not eb) and within_36h:
        return True

    # 4. Token Jaccard similarity
    sa = _token_set(ta)
    sb = _token_set(tb)
    if sa and sb:
        jac = len(sa & sb) / float(len(sa | sb))
        if jac >= 0.50:
            return True
    return False


def _merge_sources(existing: List[Dict[str, str]], incoming: List[Dict[str, str]]) -> List[Dict[str, str]]:
    out: List[Dict[str, str]] = []
    seen: Set[str] = set()
    for src in list(existing or []) + list(incoming or []):
        if not isinstance(src, dict):
            continue
        url = str(src.get("url") or "").strip()
        name = _strip_emoji(src.get("name") or src.get("source_name") or "").strip() or "Source"
        key = _norm_url(url) or name.lower()
        if key in seen:
            continue
        seen.add(key)
        out.append({"name": name[:48], "url": url})
        if len(out) >= 6:
            break
    return out


def _make_item_id(occurred_at: str, title: str, entity: str) -> str:
    seed = f"{occurred_at[:13]}|{entity}|{_clean_headline(title).lower()}"
    return "td_" + hashlib.sha256(seed.encode("utf-8")).hexdigest()[:12]


def _earliest_valid_iso(timestamps: List[Any]) -> Optional[str]:
    valid: List[datetime] = []
    for raw in timestamps:
        if not raw:
            continue
        dt = parse_iso_datetime(str(raw).strip())
        if dt is not None:
            valid.append(dt)
    if not valid:
        return None
    return to_iso_shanghai(min(valid))


def _refine_clock_time(iso: str, text: str) -> str:
    pub_dt = parse_iso_datetime(iso)
    if pub_dt is None or not text:
        return iso
    m = _BEIJING_CLOCK_RE.search(text)
    if not m:
        return iso
    period = (m.group(1) or m.group(4) or "").strip()
    hh_raw = m.group(2) or m.group(5)
    mm_raw = m.group(3) or m.group(6)
    try:
        hh = int(hh_raw)
        mm = int(mm_raw)
    except Exception:
        return iso
    if not (0 <= hh <= 23 and 0 <= mm <= 59):
        return iso
    if period in ("下午", "晚上", "晚间") and 1 <= hh <= 11:
        hh += 12
    pub_sh = parse_iso_datetime(to_iso_shanghai(pub_dt)) or pub_dt
    for day_offset in (0, -1):
        cand_dt = (pub_sh + timedelta(days=day_offset)).replace(hour=hh, minute=mm, second=0, microsecond=0)
        delta_s = (pub_sh - cand_dt).total_seconds()
        if 0 < delta_s <= 8 * 3600:
            return to_iso_shanghai(cand_dt)
    return iso


def _trim_at_clause(text: str, max_len: int = 44) -> str:
    s = _clean_headline(text)
    if len(s) <= max_len:
        return s
    cut = s[:max_len]
    for sep in ("，", "：", "；", "。", "、", ", ", " - "):
        idx = cut.rfind(sep)
        if idx >= 12:
            return cut[:idx].strip(" ·|-—，：；,")
    return cut[: max_len - 1].rstrip("，,；; ") + "..."


def _en_looks_aligned(title_zh: str, title_en: str, entity: str) -> bool:
    if not title_en or len(_CJK_RE.findall(title_en)) >= 2:
        return False
    if entity and entity != "Tech":
        ent_low = entity.lower()
        en_low = title_en.lower()
        if ent_low not in en_low and ent_low not in title_zh.lower():
            return False
    return True


def _deterministic_item_from_cluster(cl: Dict[str, Any]) -> Dict[str, Any]:
    raw_t = _clean_headline(cl.get("raw_title") or "")
    raw_en = _clean_headline(cl.get("raw_title_en") or "")
    summary = _strip_emoji(cl.get("raw_summary") or "")
    summary_en = _strip_emoji(cl.get("raw_summary_en") or "")
    entity = str(cl.get("entity") or _infer_entity(f"{raw_t} {raw_en}"))
    domain = str(cl.get("domain") or _infer_domain(f"{raw_t} {raw_en} {summary}"))
    if domain not in _VALID_DOMAINS:
        domain = "ai_model"
    region = str(cl.get("region") or _infer_region(entity, f"{raw_t} {raw_en} {summary}"))
    if region not in ("china", "global"):
        region = _infer_region(entity, f"{raw_t} {raw_en} {summary}")
    tok = _extract_highlight_token(f"{raw_t} {raw_en}")
    headline_zh = _trim_at_clause(raw_t, 44)
    if tok and tok not in headline_zh and f"「{tok}」" not in headline_zh and len(headline_zh) + len(tok) + 6 <= 48:
        headline_zh = f"{entity}发布「{tok}」：{headline_zh}" if entity != "Tech" else headline_zh

    valid_en = raw_en if _en_looks_aligned(raw_t, raw_en, entity) else ""
    if not valid_en and tok and entity != "Tech":
        valid_en = f"{entity} updates {tok}"
    detail_zh = summary[:160] if summary else headline_zh
    detail_en = summary_en[:190] if (summary_en and len(_CJK_RE.findall(summary_en)) < 2) else valid_en
    sources = list(cl.get("sources") or [])
    imp = (
        "milestone"
        if (cl.get("is_first_hand") or len(sources) >= 2 or re.search(r"发布|开源|试飞|回收|入轨|双捕|launch|release|open[\s-]?source", raw_t, re.I))
        else "notable"
    )
    return {
        "id": cl["id"],
        "occurred_at": cl["occurred_at"],
        "entity": entity,
        "region": region,
        "highlight_token": tok,
        "domain": domain,
        "importance": imp,
        "headline_zh": headline_zh,
        "headline_en": valid_en or "",
        "detail_zh": detail_zh,
        "detail_en": detail_en or "",
        "breakthrough_zh": _DOMAIN_BREAKTHROUGH_FALLBACK_ZH.get(domain, _DOMAIN_BREAKTHROUGH_FALLBACK_ZH["ai_model"]),
        "breakthrough_en": _DOMAIN_BREAKTHROUGH_FALLBACK_EN.get(domain, _DOMAIN_BREAKTHROUGH_FALLBACK_EN["ai_model"]),
        "source_count": max(1, len(sources)),
        "sources": sources,
        "event_id": cl.get("event_id") or None,
    }


def _curate_with_llm(
    clusters: List[Dict[str, Any]],
    *,
    root: Path,
    generated_at_iso: str,
) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    cache_path = root / "data" / "tech_daily_cache.json"
    cache_doc = load_json_if_exists(cache_path, default={}) or {}
    if not isinstance(cache_doc, dict) or cache_doc.get("schema_version") != SCHEMA_VERSION:
        cache_doc = {}
    cached_by_sig: Dict[str, Dict[str, Any]] = dict(cache_doc.get("items") or {})
    merged_aliases: Dict[str, str] = dict(cache_doc.get("merged_into") or {})

    results_map: Dict[str, Dict[str, Any]] = {}
    uncached: List[Dict[str, Any]] = []
    for cl in clusters:
        sig = cl["sig"]
        if sig in merged_aliases:
            target_id = merged_aliases[sig]
            if target_id in results_map:
                results_map[target_id]["sources"] = _merge_sources(results_map[target_id]["sources"], cl["sources"])
                results_map[target_id]["source_count"] = max(1, len(results_map[target_id]["sources"]))
            continue
        if sig in cached_by_sig and isinstance(cached_by_sig[sig], dict) and cached_by_sig[sig].get("headline_zh"):
            item = dict(cached_by_sig[sig])
            item["id"] = cl["id"]
            item["occurred_at"] = cl["occurred_at"]
            item["region"] = item.get("region") if item.get("region") in ("china", "global") else cl["region"]
            item["sources"] = _merge_sources(item.get("sources") or [], cl["sources"])
            item["source_count"] = max(1, len(item["sources"]))
            if cl.get("event_id") and not item.get("event_id"):
                item["event_id"] = cl["event_id"]
            results_map[cl["id"]] = item
        else:
            uncached.append(cl)

    meta: Dict[str, Any] = {"llm_used": False, "model_used": None, "cache_hits": len(results_map)}
    if not uncached:
        return list(results_map.values()), meta

    if not collect_api_key_slots():
        for cl in uncached:
            results_map[cl["id"]] = _deterministic_item_from_cluster(cl)
        return list(results_map.values()), meta

    # Chunk into 12-item batches (max 5 chunks = 60 fresh clusters/run) so Gemini JSON stays clean & within token limit
    targets = uncached[:60]
    chunk_size = 12
    total_chunks = (len(targets) + chunk_size - 1) // chunk_size
    cache_dirty = False

    for c_idx in range(total_chunks):
        batch = targets[c_idx * chunk_size : (c_idx + 1) * chunk_size]
        batch_by_id = {c["id"]: c for c in batch}
        compact_in = [
            {
                "id": c["id"],
                "occurred_at": c["occurred_at"],
                "entity": c["entity"],
                "region_hint": c["region"],
                "title": c["raw_title"][:120],
                "title_en": c.get("raw_title_en", "")[:120],
                "summary": c.get("raw_summary", "")[:180],
                "source_count": len(c["sources"]),
            }
            for c in batch
        ]
        prompt = (
            "你是镜信「科技圈每日总结」主编。请把下面科技候选新闻提炼成极简、利落、绝不重复的【科技突破时间线】。\n"
            "风格参考示例：\n"
            "- OpenAI放出实时对话模型「GPT-Live-1.2」\n"
            "- Google发布下一代Flash级模型「Gemini Helium」\n"
            "- SpaceX V3 助推器首次被塔臂接住\n"
            "- Figure 公布训练场「The Loop」：400台机器人协同学习\n"
            "严格要求：\n"
            "1. 保留所有真实科技/AI/大模型/智能体/开源/航天/机器人/芯片/硬件的新发布、预览与技术里程碑（通常每12条候选保留4~10条）；严格剔除纯股价、财报、宏观、政治（如国台办/民进党/关税）、高管吐槽八卦、早报合集、跑分爆料、政策补贴通告。\n"
            "2. 语义相同的同一件事必须合并到一条里，并在 merged_ids 中列出被合并的 id。\n"
            "3. headline_zh 严格控制在 10~32 字，关键模型名/产品名/项目名用「...」包裹，禁止标题党、截断省略号和Emoji。\n"
            "4. headline_en 必须是与 headline_zh 严格对应的简洁英文短句，不含中文。\n"
            "5. detail_zh (45~120字) 写清核心规格/数据/开放范围；detail_en 对应英文。\n"
            "6. breakthrough_zh (1句话) 点破技术突破点或行业影响；breakthrough_en 对应英文。\n"
            "7. region 只能取 china（中国企业/机构/国产模型芯片航天）或 global（海外企业/机构）。\n"
            "8. domain 只能取 ai_model | agent_oss | aerospace | robotics | chips_hw | science。\n"
            "9. importance 只能取 milestone | notable。\n"
            f"当前时间：{generated_at_iso}\n"
            f"候选列表：{compact_in}\n"
            "只输出严格 JSON 对象：\n"
            '{"items":[{"primary_id":"","merged_ids":[],"entity":"","region":"global","highlight_token":"","domain":"ai_model","importance":"milestone","headline_zh":"","headline_en":"","detail_zh":"","detail_en":"","breakthrough_zh":"","breakthrough_en":""}]}'
        )
        res = call_gemini_json(
            scope="tech_daily",
            prompt=prompt,
            models=("gemini-4-helium", "gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.5-flash-lite"),
            temperature=0.2,
            max_output_tokens=8192,
            timeout_ms=65_000,
            base_dir=root,
        )
        item_list = (
            res.data.get("items")
            if (res.ok and isinstance(res.data, dict) and isinstance(res.data.get("items"), list))
            else (res.data if (res.ok and isinstance(res.data, list)) else None)
        )
        print(
            f"[tech_daily] chunk {c_idx + 1}/{total_chunks} ok={res.ok} model={res.model_used} "
            f"items={len(item_list) if item_list is not None else 0} err={res.error_message or 'none'}",
            flush=True,
        )
        used_ids: Set[str] = set()
        if item_list is not None:
            meta["llm_used"] = True
            meta["model_used"] = res.model_used or meta["model_used"]
            for raw_out in item_list:
                if not isinstance(raw_out, dict):
                    continue
                pid = str(raw_out.get("primary_id") or raw_out.get("id") or "").strip()
                if pid not in batch_by_id or pid in used_ids:
                    continue
                base_cl = batch_by_id[pid]
                used_ids.add(pid)
                merged_sources = list(base_cl["sources"])
                earliest_iso = base_cl["occurred_at"]
                earliest_dt = parse_iso_datetime(earliest_iso)
                for mid in raw_out.get("merged_ids") or []:
                    mid_s = str(mid or "").strip()
                    if mid_s in batch_by_id and mid_s != pid and mid_s not in used_ids:
                        used_ids.add(mid_s)
                        m_cl = batch_by_id[mid_s]
                        merged_sources = _merge_sources(merged_sources, m_cl["sources"])
                        merged_aliases[m_cl["sig"]] = pid
                        mdt = parse_iso_datetime(m_cl["occurred_at"])
                        if mdt and (earliest_dt is None or mdt < earliest_dt):
                            earliest_dt = mdt
                            earliest_iso = m_cl["occurred_at"]
                hz = _strip_emoji(raw_out.get("headline_zh") or "")
                if not hz:
                    continue
                he = _strip_emoji(raw_out.get("headline_en") or "")
                dz = _strip_emoji(raw_out.get("detail_zh") or "")
                de = _strip_emoji(raw_out.get("detail_en") or "")
                bz = _strip_emoji(raw_out.get("breakthrough_zh") or "")
                be = _strip_emoji(raw_out.get("breakthrough_en") or "")
                dom = str(raw_out.get("domain") or base_cl["domain"]).strip().lower()
                if dom not in _VALID_DOMAINS:
                    dom = base_cl["domain"]
                imp = str(raw_out.get("importance") or "notable").strip().lower()
                ent = _strip_emoji(raw_out.get("entity") or base_cl["entity"])[:24] or base_cl["entity"]
                reg_raw = str(raw_out.get("region") or "").strip().lower()
                reg = reg_raw if reg_raw in ("china", "global") else _infer_region(ent, f"{hz} {he}", base_cl["region"])
                curated = {
                    "id": pid,
                    "occurred_at": earliest_iso,
                    "entity": ent,
                    "region": reg,
                    "highlight_token": _strip_emoji(raw_out.get("highlight_token") or "")[:36],
                    "domain": dom,
                    "importance": "milestone" if imp == "milestone" else "notable",
                    "headline_zh": hz[:56],
                    "headline_en": he[:140] if (he and len(_CJK_RE.findall(he)) < 2) else (base_cl.get("raw_title_en") if _en_looks_aligned(hz, base_cl.get("raw_title_en", ""), ent) else ""),
                    "detail_zh": (dz or base_cl.get("raw_summary") or hz)[:220],
                    "detail_en": (de if (de and len(_CJK_RE.findall(de)) < 2) else (base_cl.get("raw_summary_en") if len(_CJK_RE.findall(base_cl.get("raw_summary_en") or "")) < 2 else ""))[:280],
                    "breakthrough_zh": (bz or _DOMAIN_BREAKTHROUGH_FALLBACK_ZH.get(dom, ""))[:140],
                    "breakthrough_en": (be if (be and len(_CJK_RE.findall(be)) < 2) else _DOMAIN_BREAKTHROUGH_FALLBACK_EN.get(dom, ""))[:200],
                    "source_count": max(1, len(merged_sources)),
                    "sources": merged_sources,
                    "event_id": base_cl.get("event_id") or None,
                }
                results_map[pid] = curated
                cached_by_sig[base_cl["sig"]] = curated
                cache_dirty = True
        else:
            # Chunk failed -> deterministic fallback only for this chunk
            for cl in batch:
                results_map[cl["id"]] = _deterministic_item_from_cluster(cl)

    if cache_dirty:
        if len(cached_by_sig) > 400:
            sorted_keys = sorted(
                cached_by_sig.keys(),
                key=lambda k: str((cached_by_sig[k] or {}).get("occurred_at") or ""),
                reverse=True,
            )[:400]
            cached_by_sig = {k: cached_by_sig[k] for k in sorted_keys}
        if len(merged_aliases) > 400:
            merged_aliases = dict(list(merged_aliases.items())[-400:])
        try:
            atomic_write_json(
                cache_path,
                {
                    "schema_version": SCHEMA_VERSION,
                    "updated_at": generated_at_iso,
                    "items": cached_by_sig,
                    "merged_into": merged_aliases,
                },
            )
        except Exception:
            pass

    if not meta["llm_used"]:
        for cl in uncached[60:]:
            if cl["id"] not in results_map:
                results_map[cl["id"]] = _deterministic_item_from_cluster(cl)

    return list(results_map.values()), meta


def build_tech_daily_artifact(
    *,
    batch_id: str,
    generated_at_iso: str,
    cat_docs: Dict[str, dict],
    ai_progress_doc: Optional[Dict[str, Any]] = None,
    live_wire_doc: Optional[Dict[str, Any]] = None,
    base_dir: Path | str = ".",
) -> Dict[str, Any]:
    """Build rolling 14-day deduplicated tech-only breakthrough summary `data/tech_daily.json` (v1.1)."""
    root = Path(base_dir)
    gen_dt = parse_iso_datetime(generated_at_iso) or now_shanghai()
    cutoff_dt = gen_dt - timedelta(days=14)
    cutoff_iso = cutoff_dt.strftime("%Y-%m-%d")

    timestamped_cands: List[Dict[str, Any]] = []
    undated_cands: List[Dict[str, Any]] = []

    def _push(
        *,
        title: str,
        title_en: str = "",
        summary: str = "",
        summary_en: str = "",
        timestamps: List[Any],
        sources: List[Dict[str, str]],
        region_hint: str = "",
        event_id: Optional[str] = None,
        is_first_hand: bool = False,
        from_ai_progress: bool = False,
    ) -> None:
        clean_t = _clean_headline(title)
        if not _is_tech_breakthrough(clean_t, summary, from_ai_progress=from_ai_progress):
            return
        real_iso = _earliest_valid_iso(timestamps)
        entity = _infer_entity(f"{clean_t} {title_en}")
        domain = _infer_domain(f"{clean_t} {title_en} {summary}")
        region = _infer_region(entity, f"{clean_t} {title_en} {summary}", region_hint)
        clean_srcs = _merge_sources([], sources)
        cand_en = _clean_headline(title_en) if title_en else ""
        if cand_en and not _en_looks_aligned(clean_t, cand_en, entity):
            cand_en = ""

        if real_iso is not None:
            refined_iso = _refine_clock_time(real_iso, f"{clean_t} {summary}")
            if refined_iso[:10] < cutoff_iso:
                return
            cid = _make_item_id(refined_iso, clean_t, entity)
            sig = hashlib.sha256(f"{entity}|{clean_t.lower()}".encode("utf-8")).hexdigest()[:16]
            timestamped_cands.append(
                {
                    "id": cid,
                    "sig": sig,
                    "occurred_at": refined_iso,
                    "entity": entity,
                    "region": region,
                    "domain": domain,
                    "raw_title": clean_t,
                    "raw_title_en": cand_en,
                    "raw_summary": _strip_emoji(summary)[:220],
                    "raw_summary_en": _strip_emoji(summary_en)[:260],
                    "is_first_hand": bool(is_first_hand),
                    "event_id": event_id,
                    "sources": clean_srcs,
                }
            )
        else:
            # Never fabricate generated_at_iso! Only use to enrich matching timestamped clusters.
            undated_cands.append(
                {
                    "id": "",
                    "sig": "",
                    "occurred_at": "",
                    "entity": entity,
                    "region": region,
                    "domain": domain,
                    "raw_title": clean_t,
                    "raw_title_en": cand_en,
                    "raw_summary": _strip_emoji(summary)[:220],
                    "raw_summary_en": _strip_emoji(summary_en)[:260],
                    "is_first_hand": bool(is_first_hand),
                    "event_id": event_id,
                    "sources": clean_srcs,
                }
            )

    # 1. AI Progress timeline & companies
    if isinstance(ai_progress_doc, dict):
        ai_pool: List[Dict[str, Any]] = list(ai_progress_doc.get("timeline") or [])
        for comp in ai_progress_doc.get("companies") or []:
            if isinstance(comp, dict):
                ai_pool.extend(comp.get("items") or [])
        for it in ai_pool:
            if not isinstance(it, dict) or it.get("is_baseline_milestone"):
                continue
            src_u = str(it.get("source_url") or "").strip()
            src_n = str(it.get("source_name") or "").strip()
            srcs = [{"name": src_n or "Tech Source", "url": src_u}] if (src_n or src_u) else []
            _push(
                title=str(it.get("title") or ""),
                title_en=str(it.get("title_en") or ""),
                summary=str(it.get("what_it_does") or ""),
                summary_en=str(it.get("what_it_does_en") or ""),
                timestamps=[it.get("date")],
                sources=srcs,
                region_hint=str(it.get("region") or ""),
                event_id=str(it.get("event_id") or "") or None,
                is_first_hand=bool(it.get("is_first_hand")),
                from_ai_progress=True,
            )

    # 2. All 4 Briefing categories (prefer earliest reported/published across event + sources, NEVER fetched_at)
    for cat in ("tech", "global", "general", "finance"):
        for ev in (cat_docs.get(cat) or {}).get("events") or []:
            if not isinstance(ev, dict):
                continue
            raw_srcs = [s for s in (ev.get("sources") or []) if isinstance(s, dict)]
            ts_list = [ev.get("first_reported_at"), ev.get("published_at")] + [s.get("published_at") for s in raw_srcs]
            src_refs = [
                {"name": str(s.get("source_name") or s.get("publisher_name") or ""), "url": str(s.get("url") or "")}
                for s in raw_srcs
                if s.get("source_name") or s.get("publisher_name") or s.get("url")
            ]
            _push(
                title=str(ev.get("title") or ""),
                title_en=str(ev.get("title_en") or ""),
                summary=str(ev.get("fact_summary") or ev.get("summary") or ""),
                summary_en=str(ev.get("summary_en") or ""),
                timestamps=ts_list,
                sources=src_refs,
                event_id=str(ev.get("event_id") or "") or None,
                is_first_hand=(ev.get("evidence_status") == "official_confirmed"),
            )

    # 3. Live wire items (only published_at, NEVER fetched_at)
    if isinstance(live_wire_doc, dict):
        for wit in live_wire_doc.get("items") or []:
            if not isinstance(wit, dict):
                continue
            sn = str(wit.get("source_name") or "").strip()
            su = str(wit.get("url") or "").strip()
            _push(
                title=str(wit.get("title") or ""),
                title_en=str(wit.get("title_en") or ""),
                summary=str(wit.get("excerpt") or ""),
                timestamps=[wit.get("published_at")],
                sources=[{"name": sn or "Wire", "url": su}] if (sn or su) else [],
                is_first_hand=(wit.get("importance") == "high"),
            )

    # Layer 1 clustering on timestamped candidates ONLY (prefer earliest timestamp, first-hand & richer summaries)
    timestamped_cands.sort(
        key=lambda c: (1 if c["is_first_hand"] else 0, len(c["raw_summary"]), c["occurred_at"]),
        reverse=True,
    )
    clusters: List[Dict[str, Any]] = []
    for cand in timestamped_cands:
        matched = next((cl for cl in clusters if _are_similar_candidates(cl, cand)), None)
        if matched is None:
            clusters.append(cand)
        else:
            matched["sources"] = _merge_sources(matched["sources"], cand["sources"])
            if not matched.get("raw_title_en") and cand.get("raw_title_en") and _en_looks_aligned(matched["raw_title"], cand["raw_title_en"], matched["entity"]):
                matched["raw_title_en"] = cand["raw_title_en"]
            if len(cand.get("raw_summary") or "") > len(matched.get("raw_summary") or ""):
                matched["raw_summary"] = cand["raw_summary"]
            if not matched.get("event_id") and cand.get("event_id"):
                matched["event_id"] = cand["event_id"]
            if cand.get("is_first_hand"):
                matched["is_first_hand"] = True
            d_m = parse_iso_datetime(matched["occurred_at"])
            d_c = parse_iso_datetime(cand["occurred_at"])
            if d_c and (d_m is None or d_c < d_m):
                matched["occurred_at"] = cand["occurred_at"]

    # Enrich matching timestamped clusters with undated sources (WITHOUT ever altering occurred_at!)
    for uc in undated_cands:
        matched = next((cl for cl in clusters if _are_similar_candidates(cl, uc)), None)
        if matched is not None:
            matched["sources"] = _merge_sources(matched["sources"], uc["sources"])
            if not matched.get("event_id") and uc.get("event_id"):
                matched["event_id"] = uc["event_id"]
            if len(uc.get("raw_summary") or "") > len(matched.get("raw_summary") or ""):
                matched["raw_summary"] = uc["raw_summary"]

    clusters.sort(key=lambda c: c["occurred_at"], reverse=True)
    curated_new, llm_meta = _curate_with_llm(clusters[:90], root=root, generated_at_iso=generated_at_iso)

    # Merge only existing schema v1.2 items (cleanly purging stale v1.0/v1.1 deterministic overflow items)
    existing_doc = load_json_if_exists(root / "data" / "tech_daily.json", default={}) or {}
    combined_items: List[Dict[str, Any]] = list(curated_new)
    if (
        isinstance(existing_doc, dict)
        and str(existing_doc.get("schema_version") or "").startswith("1.2")
        and isinstance(existing_doc.get("items"), list)
    ):
        for old_it in existing_doc["items"]:
            if not isinstance(old_it, dict) or not old_it.get("headline_zh"):
                continue
            occ = str(old_it.get("occurred_at") or "")
            if occ[:10] < cutoff_iso:
                continue
            old_probe = {
                "raw_title": str(old_it.get("headline_zh") or ""),
                "entity": str(old_it.get("entity") or ""),
                "occurred_at": occ,
                "sources": old_it.get("sources") or [],
            }
            dup = next(
                (
                    cur
                    for cur in combined_items
                    if cur.get("id") == old_it.get("id")
                    or _are_similar_candidates(
                        {
                            "raw_title": str(cur.get("headline_zh") or ""),
                            "entity": str(cur.get("entity") or ""),
                            "occurred_at": str(cur.get("occurred_at") or ""),
                            "sources": cur.get("sources") or [],
                        },
                        old_probe,
                    )
                ),
                None,
            )
            if dup is None:
                if old_it.get("region") not in ("china", "global"):
                    old_it["region"] = _infer_region(str(old_it.get("entity") or ""), str(old_it.get("headline_zh") or ""))
                combined_items.append(old_it)
            else:
                dup["sources"] = _merge_sources(dup.get("sources") or [], old_it.get("sources") or [])
                dup["source_count"] = max(1, len(dup["sources"]))
                d_cur = parse_iso_datetime(str(dup.get("occurred_at") or ""))
                d_old = parse_iso_datetime(occ)
                if d_old and (d_cur is None or d_old < d_cur):
                    dup["occurred_at"] = occ

    for it in combined_items:
        if it.get("region") not in ("china", "global"):
            it["region"] = _infer_region(str(it.get("entity") or ""), f"{it.get('headline_zh','')} {it.get('headline_en','')}")

    combined_items.sort(key=lambda x: str(x.get("occurred_at") or ""), reverse=True)
    combined_items = combined_items[:240]
    days_covered = sorted(
        {str(x.get("occurred_at") or "")[:10] for x in combined_items if len(str(x.get("occurred_at") or "")) >= 10},
        reverse=True,
    )

    return {
        "schema_version": SCHEMA_VERSION,
        "generated_at": generated_at_iso,
        "batch_id": batch_id,
        "generation_mode": "llm_curated" if llm_meta.get("llm_used") else "deterministic_curated",
        "model_used": llm_meta.get("model_used"),
        "total_items": len(combined_items),
        "days_covered": days_covered,
        "items": combined_items,
    }
