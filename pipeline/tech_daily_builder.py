"""Curated Daily Tech Pulse (科技圈每日总结) builder for MirrorBrief.

Produces `data/tech_daily.json`: a strictly tech-only, deduplicated, chronological
breakthrough timeline modeled on crisp "who launched / achieved what" one-liners
with hover-to-expand factual specs, breakthrough significance, and dual-timezone
timestamps (rendered in CST or Pacific Time on the frontend).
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

_EMOJI_RE = re.compile(r"[\U0001F300-\U0001FAFF\u2600-\u27BF\uFE0F\u200D]+")

_TECH_ALLOW_RE = re.compile(
    r"(?:"
    r"\b(?:gpt|chatgpt|openai|claude|anthropic|gemini|deepmind|gemma|genie|veo|sora|codex|"
    r"deepseek|mistral|qwen|glm|kimi|llama|meta\s*ai|grok|xai|muse|sakana|minimax|hunyuan|ernie|"
    r"doubao|seedance|llm|agent|agents|mcp|vllm|sglang|ollama|rag|agi|"
    r"spacex|starship|starlink|blue\s*origin|nasa|falcon\s*9|booster|"
    r"figure|optimus|unitree|robotics|humanoid|"
    r"nvidia|tsmc|amd|intel|qualcomm|broadcom|asml|tpu|gpu|npu|hbm|cuda|blackwell|rubin|"
    r"neuralink|quantum|open[\s-]?source|github|hugging\s*face|apple\s*intelligence|sdk|cli|api)\b|"
    r"大模型|智能体|开源|算力|芯片|半导体|光刻|量子|脑机|星舰|星链|火箭|助推器|塔臂|"
    r"宇树|人形机器人|具身智能|模型发布|权重|推理|多模态|编程智能体|千问|混元|文心|豆包|智谱|月之暗面"
    r")",
    re.I,
)

_TECH_RELEASE_VERB_RE = re.compile(
    r"(?:发布|公布|推出|上线|开源|放出|升级|试飞|入轨|回收|接住|释放|突破|亮相|内测|公测|登顶|"
    r"launch(?:es|ed)?|release(?:s|d)?|unveil(?:s|ed)?|open[\s-]?source(?:s|d)?|introduc(?:e|es|ed)|"
    r"announc(?:e|es|ed)|ship(?:s|ped)?|deploy(?:s|ed)?|upgrade(?:s|d)?|catch(?:es)?|orbit|breakthrough)",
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

_KNOWN_ENTITIES: Tuple[Tuple[str, re.Pattern[str]], ...] = (
    ("OpenAI", re.compile(r"\b(?:openai|chatgpt|gpt-\d|gpt-live|sora|codex|skydive)\b", re.I)),
    ("Google", re.compile(r"\b(?:google|deepmind|gemini|gemma|genie|veo|alphafold|alphaevolve)\b", re.I)),
    ("Anthropic", re.compile(r"\b(?:anthropic|claude)\b", re.I)),
    ("SpaceX", re.compile(r"\b(?:spacex|starship|starlink|falcon\s*9)\b|星舰|星链|塔臂", re.I)),
    ("DeepSeek", re.compile(r"\bdeepseek\b", re.I)),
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
    ("Zhipu", re.compile(r"\b(?:zhipu|glm-\d)\b|智谱", re.I)),
    ("Kimi", re.compile(r"\b(?:kimi|moonshot)\b|月之暗面", re.I)),
    ("MiniMax", re.compile(r"\b(?:minimax|hailuo)\b|海螺", re.I)),
    ("ByteDance", re.compile(r"\b(?:bytedance|doubao|seedance|ui-tars)\b|字节|豆包", re.I)),
    ("Tencent", re.compile(r"\b(?:tencent|hunyuan|hy4)\b|腾讯|混元", re.I)),
    ("Baidu", re.compile(r"\b(?:baidu|ernie)\b|百度|文心", re.I)),
    ("Huawei", re.compile(r"\b(?:huawei|pangu|openpangu)\b|华为|盘古|昇腾", re.I)),
    ("Apple", re.compile(r"\bapple\b|苹果", re.I)),
    ("Microsoft", re.compile(r"\bmicrosoft\b|微软|phi-\d", re.I)),
    ("Neuralink", re.compile(r"\bneuralink\b|脑机接口", re.I)),
    ("Blue Origin", re.compile(r"\bblue\s*origin\b|蓝色起源", re.I)),
    ("NASA", re.compile(r"\bnasa\b", re.I)),
)

_HIGHLIGHT_TOKEN_RE = re.compile(
    r"(?:「([^」]{2,32})」|"
    r"\b((?:GPT-\d+(?:\.\d+)?(?:\s+(?:Astra|Sol|Cyber|Mini|Turbo|Pro))?|GPT-Live-\d+(?:\.\d+)?|"
    r"Claude\s+(?:Opus|Sonnet|Haiku|Fable|Mythos)(?:\s+\d+(?:\.\d+)?)?|"
    r"Gemini\s+(?:Helium|Neon|Argon|Hydrogen|Carbon|Decision\s*\d+|Omni|\d+(?:\.\d+)?(?:\s+(?:Pro|Flash|Ultra))?)|"
    r"DeepSeek-[A-Za-z0-9.-]+|Mistral\s+\d+(?:\s+Flash)?|Muse\s+Glimmer(?:\s+\d+(?:\.\d+)?(?:\s+\d+B)?)?|"
    r"Sakana\s+Code|Qwen\d+(?:\.\d+)?(?:-[A-Za-z0-9]+)?|GLM-\d+(?:\.\d+)?|Kimi\s+K\d+(?:\.\d+)?|"
    r"Grok[\s-]*\d+(?:\.\d+)?|Llama[\s-]*\d+(?:\.\d+)?|Starship\s*\d*|Starlink\s*V?\d*|The\s+Loop|"
    r"Skydive|Freefall|Optimus\s*\d*|Genie\s*\d+|DiffusionGemma|Veo\s*\d+|Sora\s*\d*|Alpamayo\s*\d+(?:\.\d+)?))\b)",
    re.I,
)

_VALID_DOMAINS = {"ai_model", "agent_oss", "aerospace", "robotics", "chips_hw", "science"}
_CJK_RE = re.compile(r"[\u4e00-\u9fff]")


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


def _infer_domain(text: str) -> str:
    low = text.lower()
    if re.search(r"spacex|starship|starlink|blue\s*origin|nasa|falcon|星舰|星链|火箭|助推器|塔臂|轨道", low):
        return "aerospace"
    if re.search(r"\bfigure\b|optimus|unitree|humanoid|robotics|the\s+loop|宇树|人形机器人|具身智能|机器人", low):
        return "robotics"
    if re.search(r"nvidia|tsmc|amd|intel|tpu|gpu|hbm|asml|cuda|blackwell|rubin|光刻|芯片|半导体|晶圆|算力集群", low):
        return "chips_hw"
    if re.search(r"neuralink|quantum|alphafold|protein|fusion|脑机|量子|核聚变|论文|科研|物理仿真", low):
        return "science"
    if re.search(r"agent|智能体|开源|open[\s-]?source|github|hugging\s*face|sdk|cli|api|codex|cursor|freefall|skydive|sakana\s+code|vllm|sglang", low):
        return "agent_oss"
    return "ai_model"


def _extract_highlight_token(text: str) -> str:
    m = _HIGHLIGHT_TOKEN_RE.search(text)
    if not m:
        return ""
    tok = (m.group(1) or m.group(2) or "").strip()
    return re.sub(r"\s+", " ", tok)[:32]


def _is_tech_breakthrough(title: str, summary: str = "", *, from_ai_progress: bool = False) -> bool:
    clean_t = _clean_headline(title)
    if len(clean_t) < 6:
        return False
    blob = f"{clean_t} {summary[:220]}"
    if _FINANCE_NOISE_RE.search(clean_t):
        # Allow only if it is clearly a major hardware/model launch/flight, never stock commentary
        if re.search(r"股价|涨停|跌停|暴涨|暴跌|重挫|市值|财报|季报|营收|回购|ipo|etf|a股|美股|降息|美联储|关税|油价|金价|起诉|裁员|离职|stock|shares|earnings|dividend|lawsuit|layoff", clean_t, re.I):
            return False
    if not _TECH_ALLOW_RE.search(blob):
        return False
    if from_ai_progress:
        return True
    return bool(_TECH_RELEASE_VERB_RE.search(blob))


def _are_similar_candidates(a: Dict[str, Any], b: Dict[str, Any]) -> bool:
    ua = _norm_url(a.get("source_url") or "")
    ub = _norm_url(b.get("source_url") or "")
    if ua and ub and ua == ub:
        return True
    ta = _clean_headline(a.get("raw_title") or "").lower()
    tb = _clean_headline(b.get("raw_title") or "").lower()
    if not ta or not tb:
        return False
    if ta == tb or (len(ta) >= 12 and (ta in tb or tb in ta)):
        return True
    ha = _extract_highlight_token(a.get("raw_title") or "").lower()
    hb = _extract_highlight_token(b.get("raw_title") or "").lower()
    ea = str(a.get("entity") or "")
    eb = str(b.get("entity") or "")
    if ha and hb and ha == hb and len(ha) >= 4 and (ea == eb or not ea or not eb):
        # Same entity + exact same model/product token within 36 hours -> merge
        da = parse_iso_datetime(str(a.get("occurred_at") or ""))
        db = parse_iso_datetime(str(b.get("occurred_at") or ""))
        if da and db and abs((da - db).total_seconds()) <= 36 * 3600:
            return True
    sa = _token_set(ta)
    sb = _token_set(tb)
    if sa and sb:
        jac = len(sa & sb) / float(len(sa | sb))
        if jac >= 0.56:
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


def _normalize_iso(raw_ts: Any, fallback_iso: str) -> str:
    dt = parse_iso_datetime(str(raw_ts or "").strip())
    if dt is None:
        dt = parse_iso_datetime(fallback_iso) or now_shanghai()
    return to_iso_shanghai(dt)


def _deterministic_item_from_cluster(cl: Dict[str, Any]) -> Dict[str, Any]:
    raw_t = _clean_headline(cl.get("raw_title") or "")
    raw_en = _clean_headline(cl.get("raw_title_en") or "")
    summary = _strip_emoji(cl.get("raw_summary") or "")
    summary_en = _strip_emoji(cl.get("raw_summary_en") or "")
    entity = str(cl.get("entity") or _infer_entity(f"{raw_t} {raw_en}"))
    domain = str(cl.get("domain") or _infer_domain(f"{raw_t} {raw_en} {summary}"))
    tok = _extract_highlight_token(f"{raw_t} {raw_en}")
    headline_zh = raw_t
    if len(headline_zh) > 38:
        headline_zh = headline_zh[:37].rstrip("，,；; ") + "..."
    if tok and tok not in headline_zh and f"「{tok}」" not in headline_zh and len(headline_zh) + len(tok) + 2 <= 42:
        headline_zh = f"{entity}发布「{tok}」：{headline_zh}" if entity != "Tech" else f"{headline_zh}"
    headline_en = raw_en if (raw_en and len(_CJK_RE.findall(raw_en)) < 2) else ""
    if not headline_en and tok and entity != "Tech":
        headline_en = f"{entity} updates {tok}"
    detail_zh = summary[:150] if summary else headline_zh
    detail_en = summary_en[:180] if (summary_en and len(_CJK_RE.findall(summary_en)) < 2) else headline_en
    sources = list(cl.get("sources") or [])
    imp = "milestone" if (cl.get("is_first_hand") or len(sources) >= 2 or re.search(r"发布|开源|试飞|回收|入轨|launch|release|open[\s-]?source", raw_t, re.I)) else "notable"
    return {
        "id": cl["id"],
        "occurred_at": cl["occurred_at"],
        "entity": entity,
        "highlight_token": tok,
        "domain": domain if domain in _VALID_DOMAINS else "ai_model",
        "importance": imp,
        "headline_zh": headline_zh,
        "headline_en": headline_en or headline_zh,
        "detail_zh": detail_zh,
        "detail_en": detail_en or detail_zh,
        "breakthrough_zh": "前沿技术发布与生态进展，点击原文核查完整技术报告。" if not cl.get("is_first_hand") else "来自官方一手信源的技术更新，建议结合指标验证实际表现。",
        "breakthrough_en": "Verified frontier tech update; open the primary source for full benchmarks and specs.",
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
    if not isinstance(cache_doc, dict):
        cache_doc = {}
    cached_by_sig: Dict[str, Dict[str, Any]] = dict(cache_doc.get("items") or {})
    merged_aliases: Dict[str, str] = dict(cache_doc.get("merged_into") or {})

    # Separate clusters already curated vs fresh uncached ones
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

    batch = uncached[:45]
    batch_by_id = {c["id"]: c for c in batch}
    compact_in = [
        {
            "id": c["id"],
            "occurred_at": c["occurred_at"],
            "entity": c["entity"],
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
        "1. 剔除纯股价、财报、宏观、政治、八卦、营销活动等非科技突破内容（不要放进 items）。\n"
        "2. 语义相同的同一件事必须合并到一条里，并在 merged_ids 中列出被合并的 id。\n"
        "3. headline_zh 严格控制在 10~34 字，关键模型名/产品名/项目名用「...」包裹，禁止标题党和Emoji。\n"
        "4. headline_en 必须是地道简洁的英文新闻短句，不含中文。\n"
        "5. detail_zh (50~130字) 写清核心规格/数据/开放范围；detail_en 对应英文。\n"
        "6. breakthrough_zh (1句话) 点破技术突破点或行业影响；breakthrough_en 对应英文。\n"
        "7. domain 只能取 ai_model | agent_oss | aerospace | robotics | chips_hw | science。\n"
        "8. importance 只能取 milestone | notable。\n"
        f"当前时间：{generated_at_iso}\n"
        f"候选列表：{compact_in}\n"
        "只输出严格 JSON 对象：\n"
        '{"items":[{"primary_id":"","merged_ids":[],"entity":"","highlight_token":"","domain":"ai_model","importance":"milestone","headline_zh":"","headline_en":"","detail_zh":"","detail_en":"","breakthrough_zh":"","breakthrough_en":""}]}'
    )
    res = call_gemini_json(
        scope="tech_daily",
        prompt=prompt,
        models=("gemini-4-helium", "gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.5-flash-lite"),
        temperature=0.2,
        max_output_tokens=8192,
        timeout_ms=70_000,
        base_dir=root,
    )
    used_ids: Set[str] = set()
    if res.ok and isinstance(res.data, dict) and isinstance(res.data.get("items"), list):
        meta["llm_used"] = True
        meta["model_used"] = res.model_used
        for raw_out in res.data["items"]:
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
            imp = str(raw_out.get("importance") or "notable").strip().lower()
            curated = {
                "id": pid,
                "occurred_at": earliest_iso,
                "entity": _strip_emoji(raw_out.get("entity") or base_cl["entity"])[:24] or base_cl["entity"],
                "highlight_token": _strip_emoji(raw_out.get("highlight_token") or "")[:36],
                "domain": dom if dom in _VALID_DOMAINS else base_cl["domain"],
                "importance": "milestone" if imp == "milestone" else "notable",
                "headline_zh": hz[:56],
                "headline_en": he[:140] if (he and len(_CJK_RE.findall(he)) < 2) else (base_cl.get("raw_title_en") or hz)[:140],
                "detail_zh": (dz or base_cl.get("raw_summary") or hz)[:220],
                "detail_en": (de if (de and len(_CJK_RE.findall(de)) < 2) else (base_cl.get("raw_summary_en") or he or hz))[:280],
                "breakthrough_zh": bz[:140],
                "breakthrough_en": be[:200] if (be and len(_CJK_RE.findall(be)) < 2) else "",
                "source_count": max(1, len(merged_sources)),
                "sources": merged_sources,
                "event_id": base_cl.get("event_id") or None,
            }
            results_map[pid] = curated
            cached_by_sig[base_cl["sig"]] = curated
        # Bound cache cleanly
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
                {"updated_at": generated_at_iso, "items": cached_by_sig, "merged_into": merged_aliases},
            )
        except Exception:
            pass
    else:
        for cl in uncached:
            results_map[cl["id"]] = _deterministic_item_from_cluster(cl)

    # Also keep overflow uncached items beyond batch[:45] via deterministic pass
    for cl in uncached[45:]:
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
    """Build rolling 14-day deduplicated tech-only breakthrough summary `data/tech_daily.json`."""
    root = Path(base_dir)
    gen_dt = parse_iso_datetime(generated_at_iso) or now_shanghai()
    cutoff_dt = gen_dt - timedelta(days=14)
    cutoff_iso = cutoff_dt.strftime("%Y-%m-%d")

    raw_candidates: List[Dict[str, Any]] = []

    def _push(
        *,
        title: str,
        title_en: str = "",
        summary: str = "",
        summary_en: str = "",
        occurred_at: Any = "",
        source_name: str = "",
        source_url: str = "",
        event_id: Optional[str] = None,
        is_first_hand: bool = False,
        from_ai_progress: bool = False,
    ) -> None:
        clean_t = _clean_headline(title)
        if not _is_tech_breakthrough(clean_t, summary, from_ai_progress=from_ai_progress):
            return
        iso = _normalize_iso(occurred_at, generated_at_iso)
        if iso[:10] < cutoff_iso:
            return
        entity = _infer_entity(f"{clean_t} {title_en}")
        domain = _infer_domain(f"{clean_t} {title_en} {summary}")
        cid = _make_item_id(iso, clean_t, entity)
        sig = hashlib.sha256(f"{entity}|{clean_t.lower()}".encode("utf-8")).hexdigest()[:16]
        srcs = [{"name": _strip_emoji(source_name) or "Tech Source", "url": str(source_url or "").strip()}] if (source_name or source_url) else []
        raw_candidates.append(
            {
                "id": cid,
                "sig": sig,
                "occurred_at": iso,
                "entity": entity,
                "domain": domain,
                "raw_title": clean_t,
                "raw_title_en": _clean_headline(title_en) if title_en else "",
                "raw_summary": _strip_emoji(summary)[:220],
                "raw_summary_en": _strip_emoji(summary_en)[:260],
                "is_first_hand": bool(is_first_hand),
                "event_id": event_id,
                "sources": srcs,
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
            _push(
                title=str(it.get("title") or ""),
                title_en=str(it.get("title_en") or ""),
                summary=str(it.get("what_it_does") or ""),
                summary_en=str(it.get("what_it_does_en") or ""),
                occurred_at=it.get("date") or generated_at_iso,
                source_name=str(it.get("source_name") or ""),
                source_url=str(it.get("source_url") or ""),
                event_id=str(it.get("event_id") or "") or None,
                is_first_hand=bool(it.get("is_first_hand")),
                from_ai_progress=True,
            )

    # 2. Briefing category events (tech primary, global/general tech breakthroughs)
    for cat in ("tech", "global", "general"):
        for ev in (cat_docs.get(cat) or {}).get("events") or []:
            if not isinstance(ev, dict):
                continue
            srcs = [s for s in (ev.get("sources") or []) if isinstance(s, dict)]
            s0 = srcs[0] if srcs else {}
            _push(
                title=str(ev.get("title") or ""),
                title_en=str(ev.get("title_en") or ""),
                summary=str(ev.get("fact_summary") or ev.get("summary") or ""),
                summary_en=str(ev.get("summary_en") or ""),
                occurred_at=ev.get("latest_reported_at") or ev.get("first_reported_at") or ev.get("published_at") or generated_at_iso,
                source_name=str(s0.get("source_name") or s0.get("publisher_name") or ""),
                source_url=str(s0.get("url") or ""),
                event_id=str(ev.get("event_id") or "") or None,
                is_first_hand=(ev.get("evidence_status") == "official_confirmed"),
            )

    # 3. Live wire items
    if isinstance(live_wire_doc, dict):
        for wit in live_wire_doc.get("items") or []:
            if not isinstance(wit, dict):
                continue
            _push(
                title=str(wit.get("title") or ""),
                title_en=str(wit.get("title_en") or ""),
                summary=str(wit.get("excerpt") or ""),
                occurred_at=wit.get("published_at") or wit.get("fetched_at") or generated_at_iso,
                source_name=str(wit.get("source_name") or ""),
                source_url=str(wit.get("url") or ""),
                is_first_hand=(wit.get("importance") == "high"),
            )

    # Layer 1 deterministic clustering (prefer first-hand & longer summaries, keep earliest authoritative timestamp)
    raw_candidates.sort(
        key=lambda c: (1 if c["is_first_hand"] else 0, len(c["raw_summary"]), c["occurred_at"]),
        reverse=True,
    )
    clusters: List[Dict[str, Any]] = []
    for cand in raw_candidates:
        matched = next((cl for cl in clusters if _are_similar_candidates(cl, cand)), None)
        if matched is None:
            clusters.append(cand)
        else:
            matched["sources"] = _merge_sources(matched["sources"], cand["sources"])
            if not matched.get("raw_title_en") and cand.get("raw_title_en"):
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

    # Sort newest-first before LLM curation (up to 90 recent clusters)
    clusters.sort(key=lambda c: c["occurred_at"], reverse=True)
    curated_new, llm_meta = _curate_with_llm(clusters[:90], root=root, generated_at_iso=generated_at_iso)

    # Merge with existing rolling 14-day data/tech_daily.json without dropping older verified items
    existing_doc = load_json_if_exists(root / "data" / "tech_daily.json", default={}) or {}
    combined_items: List[Dict[str, Any]] = list(curated_new)
    if isinstance(existing_doc, dict) and isinstance(existing_doc.get("items"), list):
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
                "source_url": ((old_it.get("sources") or [{}])[0] or {}).get("url", ""),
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
                            "source_url": ((cur.get("sources") or [{}])[0] or {}).get("url", ""),
                        },
                        old_probe,
                    )
                ),
                None,
            )
            if dup is None:
                combined_items.append(old_it)
            else:
                dup["sources"] = _merge_sources(dup.get("sources") or [], old_it.get("sources") or [])
                dup["source_count"] = max(1, len(dup["sources"]))

    combined_items.sort(key=lambda x: str(x.get("occurred_at") or ""), reverse=True)
    combined_items = combined_items[:240]
    days_covered = sorted({str(x.get("occurred_at") or "")[:10] for x in combined_items if len(str(x.get("occurred_at") or "")) >= 10}, reverse=True)

    return {
        "schema_version": "1.0",
        "generated_at": generated_at_iso,
        "batch_id": batch_id,
        "generation_mode": "llm_curated" if llm_meta.get("llm_used") else "deterministic_curated",
        "model_used": llm_meta.get("model_used"),
        "total_items": len(combined_items),
        "days_covered": days_covered,
        "items": combined_items,
    }
