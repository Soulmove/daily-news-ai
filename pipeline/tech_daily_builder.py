"""Curated Daily Tech Pulse (科技圈每日总结) builder for MirrorBrief v3.3.1.

Produces `data/tech_daily.json` (schema v2.0): a strictly tech-breakthrough-only,
canonically deduplicated, chronological timeline with:
- China region strictly encompassing Mainland China, Taiwan (e.g. TSMC/MediaTek),
  Hong Kong, Macao, and all Chinese cities/tech firms.
- Ironclad ban on stock/market moves, politics/sanctions/policy commentary,
  opinions/complaints, rankings/reviews/promos, and minor GitHub/HF patch churn.
- Canonical product/model deduplication so a single launch (e.g. GPT-Ada, Hy-World 3,
  Kimi K3.2 Flash, SpaceX Starship) occupies strictly ONE line at its earliest real time.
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

SCHEMA_VERSION = "2.0"
_EMOJI_RE = re.compile(r"[\U0001F300-\U0001FAFF\u2600-\u27BF\uFE0F\u200D]+")

_TECH_ALLOW_RE = re.compile(
    r"(?:"
    r"(?<![A-Za-z0-9])(?:gpt|chatgpt|openai|claude|anthropic|gemini|deepmind|gemma|genie|veo|sora|codex|"
    r"deepseek|mistral|qwen|glm|kimi|llama|meta\s*ai|grok|xai|muse|sakana|minimax|hunyuan|ernie|"
    r"doubao|seedance|llm|agent|agents|mcp|vllm|sglang|ollama|rag|agi|"
    r"spacex|starship|starlink|blue\s*origin|nasa|falcon\s*9|booster|landspace|"
    r"figure|optimus|unitree|robotics|humanoid|"
    r"nvidia|tsmc|mediatek|amd|intel|qualcomm|broadcom|asml|tpu|gpu|npu|hbm|cuda|blackwell|rubin|smic|cambricon|biwin|metax|"
    r"neuralink|quantum|open[\s-]?source|apple\s*intelligence|voxtral|physissilicon|pi\s*roam)(?![A-Za-z0-9])|"
    r"大模型|智能体|开源|算力|芯片|半导体|光刻|量子|脑机|星舰|星链|火箭|助推器|塔臂|一塔双捕|"
    r"宇树|人形机器人|具身智能|模型发布|权重|推理|多模态|编程智能体|千问|混元|文心|豆包|智谱|月之暗面|蓝箭|逆矩阵|加速进化|昇腾|台积电|联发科"
    r")",
    re.I,
)

_TECH_RELEASE_VERB_RE = re.compile(
    r"(?:发布|公布|推出|上线|开源|放出|升级|试飞|入轨|回收|接住|双捕|捕获|释放|突破|亮相|内测|公测|登顶|接入|引入|预览|启用|预告|发布报告|发布研究|"
    r"launch(?:es|ed)?|release(?:s|d)?|unveil(?:s|ed)?|open[\s-]?source(?:s|d)?|introduc(?:e|es|ed)|"
    r"announc(?:e|es|ed)|ship(?:s|ped)?|deploy(?:s|ed)?|upgrade(?:s|d)?|catch(?:es)?|orbit|breakthrough|integrat(?:e|es|ed)|preview(?:s|ed)?|debut(?:s|ed)?)",
    re.I,
)

_HARD_BAN_RE = re.compile(
    r"(?:"
    # Stocks / Markets / Finance / Macro
    r"股价|股票|股市|港股|a股|美股|恒生|恒指|纳斯达克|标普|道指|沪指|深成指|创业板|科创50|"
    r"收盘|开盘|午盘|尾盘|盘中|收评|收涨|收跌|涨超|跌超|大涨|大跌|暴涨|暴跌|走低|走高|拉升|跳水|重挫|"
    r"涨停|跌停|涨幅|跌幅|板块|概念股|应用股|个股|etf|市值|财报|季报|营收|净利|融资|估值|ipo|回购|分红|成交额|主力资金|北向资金|"
    r"美联储|fomc|降息|加息|cpi|gdp|非农|油价|金价|现货黄金|"
    r"\b(?:stock|shares|nasdaq|hang\s*seng|s&p\s*500|rally|plunge|earnings|dividend|buyback|ipo)\b|"
    # Politics / Geopolitics / Sanctions / Opinions / Complaints
    r"国台办|民进党|外交部|商务部|国会|特朗普|拜登|白宫|政府|警告称|反制|制裁|出口管制|禁令|关税|游说|监管逆风|"
    r"立法|法案|听证会|诉讼|起诉|法院|反垄断|调查|出卖.*利益|政策支持|发放.*补贴|词元补贴|补贴|"
    r"吐槽|炮轰|批评|抱怨|呼吁放慢|呼吁监管|长文呼吁|被迫低调|回应.*设厂|公开吐槽|发长文|太坏了|"
    r"裁员|离职|挖角|辞职|取消格式保证|照样扣.*钱|"
    # Rankings / Listicles / Reviews / Comparisons / Essays / Demos / Promos
    r"排行榜|排名|对比|实测|测评|横评|盘点|汇总|早报|早餐|晚报|午报|热搜|晨报|日报|周报|"
    r"观察[｜|]|评论[｜|]|综述|深度解析|如何看待|为什么|一文看懂|揭秘|内幕|专访|指南|教程|"
    r"养一只|动物园|假期活动|额度翻倍|重置卡|优惠|促销|抽奖|庆祝|crypto|bitrue|币圈|代币|打造虚拟|"
    r"跑分曝光|外观曝光|渲染图|高管已近.*ceo|行业协会.*全力支持|开源工具更新[：:]|"
    r"\b(?:best\s+open[\s-]?source|ranking|leaderboard|comparison|vs\.?\s+deepseek|holiday\s+promo|double\s+quota|crypto\s+traders)\b|"
    # Minor GitHub / HF commit churn
    r"^\[github\s+release\].*v\d+\.\d+\.\d+$|^\[hf\s+model\s+card\]|^[a-z0-9_-]+/[a-z0-9_.-]+\s*更新|\bb\d{4,}\b"
    r")",
    re.I,
)

_PHYSICAL_ROBOTICS_RE = re.compile(
    r"人形|具身|机械臂|四足|双足|机器狗|自由度|humanoid|embodied|optimus|unitree|\bfigure\b|booster|boston\s*dynamics|tesla\s*bot",
    re.I,
)

_KNOWN_ENTITIES: Tuple[Tuple[str, re.Pattern[str]], ...] = (
    ("OpenAI", re.compile(r"\b(?:openai|chatgpt|gpt-\d|gpt[\s-]*ada|gpt-live|sora|codex|skydive)\b", re.I)),
    ("Google", re.compile(r"\b(?:google|deepmind|gemini|gemma|genie|veo|alphafold|alphaevolve)\b|谷歌", re.I)),
    ("Anthropic", re.compile(r"\b(?:anthropic|claude)\b", re.I)),
    ("SpaceX", re.compile(r"\b(?:spacex|starship|starlink|falcon\s*9)\b|星舰|星链|塔臂|一塔双捕", re.I)),
    ("DeepSeek", re.compile(r"\bdeepseek\b|深度求索", re.I)),
    ("Meta", re.compile(r"\b(?:meta\s*ai|llama|muse\s+glimmer)\b", re.I)),
    ("Mistral", re.compile(r"\bmistral\b|voxtral|codestral", re.I)),
    ("Sakana", re.compile(r"\bsakana\b", re.I)),
    ("xAI", re.compile(r"\b(?:xai|grok|colossus)\b", re.I)),
    ("Figure", re.compile(r"\bfigure\b", re.I)),
    ("Unitree", re.compile(r"\bunitree\b|宇树", re.I)),
    ("Accelerated Evolution", re.compile(r"加速进化|booster\s*robotics|booster\s*1", re.I)),
    ("Inverse Matrix", re.compile(r"逆矩阵|physsilicon|physissilicon", re.I)),
    ("Biwin", re.compile(r"佰维|biwin", re.I)),
    ("Linkly", re.compile(r"\blinkly\b", re.I)),
    ("MetaX", re.compile(r"沐曦|metax", re.I)),
    ("Muyuan", re.compile(r"牧原|muyuan", re.I)),
    ("Tesla", re.compile(r"\b(?:tesla|optimus)\b|特斯拉", re.I)),
    ("NVIDIA", re.compile(r"\b(?:nvidia|nemotron|cosmos|blackwell|rubin|alpamayo)\b|英伟达", re.I)),
    ("TSMC", re.compile(r"\btsmc\b|台积电", re.I)),
    ("MediaTek", re.compile(r"\bmediatek\b|联发科", re.I)),
    ("Foxconn", re.compile(r"\bfoxconn\b|富士康|鸿海", re.I)),
    ("ASUS", re.compile(r"\basus\b|华硕", re.I)),
    ("AMD", re.compile(r"\bamd\b", re.I)),
    ("Intel", re.compile(r"\bintel\b|英特尔", re.I)),
    ("Qwen", re.compile(r"\bqwen\b|千问|通义", re.I)),
    ("Alibaba", re.compile(r"\balibaba\b|阿里", re.I)),
    ("Ant", re.compile(r"\bant\s+group\b|蚂蚁", re.I)),
    ("Zhipu", re.compile(r"\b(?:zhipu|glm-\d)\b|智谱", re.I)),
    ("Moonshot", re.compile(r"\b(?:kimi|moonshot)\b|月之暗面", re.I)),
    ("MiniMax", re.compile(r"\b(?:minimax|hailuo)\b|海螺", re.I)),
    ("ByteDance", re.compile(r"\b(?:bytedance|doubao|seedance|ui-tars)\b|字节|豆包", re.I)),
    ("Tencent", re.compile(r"\b(?:tencent|hunyuan|hy[\s-]*world|hy[\s-]*image|hy4)\b|腾讯|混元", re.I)),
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

# Taiwan, Hong Kong, Macao, and all Chinese cities & firms are strictly part of "china"
_CHINA_ENTITIES = {
    "DeepSeek", "Qwen", "Alibaba", "Ant", "Inverse Matrix", "Zhipu", "Kimi",
    "Moonshot", "MiniMax", "ByteDance", "Tencent", "Baidu", "Huawei",
    "Unitree", "Accelerated Evolution", "Booster Robotics", "Xiaomi", "DJI",
    "SenseTime", "Cambricon", "SMIC", "TSMC", "MediaTek", "Foxconn", "ASUS",
    "LandSpace", "StepFun", "01.AI", "Biwin", "Linkly", "MetaX",
    "Moore Threads", "Biren", "Muyuan",
}
_GLOBAL_ENTITIES = {
    "OpenAI", "Google", "Anthropic", "SpaceX", "Meta", "Mistral", "Sakana",
    "xAI", "Figure", "Tesla", "NVIDIA", "AMD", "Intel", "Apple", "Microsoft",
    "Neuralink", "Blue Origin", "NASA", "ASML", "Amazon", "Cohere",
    "Hugging Face", "Perplexity", "Cursor", "GitHub",
}
_CHINA_REGION_RE = re.compile(
    r"中国|国产|台湾|台北|新竹|高雄|香港|澳门|台积电|联发科|鸿海|富士康|华硕|"
    r"华为|昇腾|阿里|通义|千问|字节|豆包|腾讯|混元|百度|文心|智谱|月之暗面|"
    r"宇树|智元|加速进化|小米|大疆|寒武纪|中芯|蓝箭|逆矩阵|蚂蚁|佰维|沐曦|牧原|"
    r"中科院|清华|北大|复旦|浙大|上交|哈工大|中科大|深度求索|阶跃星辰|零一万物|商汤|旷视|海光|壁仞|摩尔线程|长鑫|长江存储|"
    r"北京|上海|深圳|杭州|广州|成都|苏州|南京|武汉|合肥|无锡|西安|重庆|天津|"
    r"\b(?:tsmc|mediatek|foxconn|asus|deepseek|qwen|kimi|moonshot|glm-\d|minimax|unitree|huawei|bytedance|tencent|baidu|xiaomi|alibaba|smic|cambricon|landspace|biwin|booster\s*robotics|metax|physissilicon|linkly)\b",
    re.I,
)

_CANONICAL_PRODUCT_PATTERNS: Tuple[Tuple[str, re.Pattern[str]], ...] = (
    ("openai:gptada", re.compile(r"(?<![A-Za-z0-9])gpt[\s-]*ada(?![A-Za-z0-9])", re.I)),
    ("openai:gpt63astra", re.compile(r"(?<![A-Za-z0-9])gpt[\s-]*6\.3[\s-]*astra(?![A-Za-z0-9])", re.I)),
    ("openai:gpt62cyber", re.compile(r"(?<![A-Za-z0-9])gpt[\s-]*6\.2[\s-]*cyber(?![A-Za-z0-9])", re.I)),
    ("github:copilot_claude56", re.compile(r"github\s*copilot.*claude.*5\.6|claude.*5\.6.*github\s*copilot", re.I)),
    ("anthropic:claude56", re.compile(r"(?<![A-Za-z0-9])claude(?:\s+(?:opus|sonnet|haiku))?\s+5\.6(?![A-Za-z0-9])", re.I)),
    ("anthropic:claude_weblogin", re.compile(r"claude.*(?:自动登录|web\s*auto[\s-]?login)", re.I)),
    ("kimi:kimik32flash", re.compile(r"(?<![A-Za-z0-9])kimi\s*k3\.2(?:\s*flash)?(?![A-Za-z0-9])|kimi\s*首款\s*flash", re.I)),
    ("tencent:hyworld3", re.compile(r"(?<![A-Za-z0-9])hy[\s-]*world\s*3(?![A-Za-z0-9])", re.I)),
    ("tencent:hyimage35", re.compile(r"(?<![A-Za-z0-9])hy[\s-]*image\s*3\.5(?![A-Za-z0-9])", re.I)),
    ("tencent:hy4", re.compile(r"(?<![A-Za-z0-9])hy\s*4(?![A-Za-z0-9])|混元\s*4", re.I)),
    ("spacex:starship_catch", re.compile(r"(?:spacex|星舰|starship).*(?:塔臂|助推器|一塔双捕|双重捕获|双捕|回收|catch)", re.I)),
    ("xai:grok_imessage", re.compile(r"grok\s*bot.*imessage|imessage.*grok", re.I)),
    ("mistral:voxtral31", re.compile(r"(?<![A-Za-z0-9])voxtral\s*3\.1(?![A-Za-z0-9])", re.I)),
    ("inversematrix:physissilicon", re.compile(r"physissilicon|physsilicon", re.I)),
    ("acceleratedevolution:booster1", re.compile(r"(?<![A-Za-z0-9])booster\s*1(?![A-Za-z0-9])", re.I)),
    ("huawei:ascend950dt", re.compile(r"(?:昇腾|ascend)\s*950dt", re.I)),
    ("earendil:piroam", re.compile(r"(?<![A-Za-z0-9])pi\s*roam(?![A-Za-z0-9])", re.I)),
    ("biwin:m350a", re.compile(r"(?<![A-Za-z0-9])m350a(?![A-Za-z0-9])", re.I)),
)

_HIGHLIGHT_TOKEN_RE = re.compile(
    r"(?:「([^」]{2,32})」|"
    r"\b((?:GPT[\s-]*Ada|GPT-\d+(?:\.\d+)?(?:\s+(?:Astra|Sol|Cyber|Mini|Turbo|Pro))?|GPT-Live-\d+(?:\.\d+)?|"
    r"Claude(?:\s+(?:Opus|Sonnet|Haiku|Fable|Mythos))?(?:\s+\d+(?:\.\d+)?)?|"
    r"Gemini\s+(?:Helium|Neon|Argon|Hydrogen|Carbon|Decision\s*\d+|Omni|\d+(?:\.\d+)?(?:\s+(?:Pro|Flash|Ultra))?)|"
    r"DeepSeek-[A-Za-z0-9.-]+|Mistral\s+\d+(?:\s+Flash)?|Voxtral\s*\d+(?:\.\d+)?|"
    r"Muse\s+Glimmer(?:\s+\d+(?:\.\d+)?(?:\s+\d+B)?)?|Sakana\s+Code|"
    r"Qwen\d+(?:\.\d+)?(?:-[A-Za-z0-9]+)?|GLM-\d+(?:\.\d+)?|Kimi\s+K\d+(?:\.\d+)?(?:\s+Flash)?|"
    r"Hy[\s-]*World\s*\d+(?:\.\d+)?|Hy[\s-]*Image\s*\d+(?:\.\d+)?|Hy4|"
    r"Grok[\s-]*(?:Bot|\d+(?:\.\d+)?)|Llama[\s-]*\d+(?:\.\d+)?|Starship\s*\d*|Starlink\s*V?\d*|The\s+Loop|"
    r"PhysisSilicon|BOOSTER\s*\d+|Pi\s*Roam|Linkly\s*Pages|M350A|SGLang|Skydive|Freefall|"
    r"Ascend\s*\d+[A-Za-z]*|Optimus\s*\d*|Genie\s*\d+|DiffusionGemma|Veo\s*\d+|Sora\s*\d*|Alpamayo\s*\d+(?:\.\d+)?))\b|"
    r"(昇腾\s*\d+[A-Za-z]*))",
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
    # Entity classification takes strict priority (overrides stale "海外" hints on TSMC/Taiwan/Chinese firms)
    if entity in _CHINA_ENTITIES:
        return "china"
    if entity in _GLOBAL_ENTITIES:
        # Only flip if headline explicitly announces a Chinese domestic facility/cluster
        if re.search(r"无锡|上海|北京|深圳|杭州|华为昇腾|国产芯片|中国首个", text or ""):
            return "china"
        return "global"
    if _CHINA_REGION_RE.search(text or ""):
        return "china"
    h = str(hint or "").strip().lower()
    if h in ("china", "cn", "国内"):
        return "china"
    return "global"


def _infer_domain(text: str) -> str:
    low = text.lower()
    if re.search(r"spacex|starship|starlink|blue\s*origin|nasa|falcon|landspace|星舰|星链|火箭|助推器|塔臂|一塔双捕|轨道", low):
        return "aerospace"
    if _PHYSICAL_ROBOTICS_RE.search(low):
        return "robotics"
    if re.search(r"nvidia|tsmc|mediatek|amd|intel|tpu|gpu|hbm|asml|cuda|blackwell|rubin|smic|cambricon|physissilicon|m350a|光刻|芯片|半导体|晶圆|算力集群", low):
        return "chips_hw"
    if re.search(r"neuralink|quantum|alphafold|protein|fusion|抗量子|脑机|量子|核聚变|科研|物理仿真", low):
        return "science"
    if re.search(r"agent|智能体|开源|open[\s-]?source|github|hugging\s*face|codex|cursor|freefall|skydive|sakana\s+code|vllm|sglang|pi\s*roam|linkly|imessage", low):
        return "agent_oss"
    return "ai_model"


def _extract_highlight_token(text: str) -> str:
    m = _HIGHLIGHT_TOKEN_RE.search(text)
    if not m:
        return ""
    tok = (m.group(1) or m.group(2) or m.group(3) or "").strip()
    return re.sub(r"\s+", " ", tok)[:32]


def _canonical_product_key(entity: str, text: str) -> Optional[str]:
    for ckey, pat in _CANONICAL_PRODUCT_PATTERNS:
        if pat.search(text or ""):
            return ckey
    tok = _extract_highlight_token(text or "")
    if tok and len(tok) >= 4:
        norm_tok = re.sub(r"[^a-z0-9\u4e00-\u9fff]+", "", tok.lower())
        if len(norm_tok) >= 4:
            ent = (entity or "").strip().lower()
            ent_part = "" if ent in ("", "tech") else ent
            return f"tok:{ent_part}:{norm_tok}"
    return None


def _passes_strict_tech_gate(title: str, summary: str = "") -> bool:
    clean_t = _clean_headline(title)
    if len(clean_t) < 6:
        return False
    if _HARD_BAN_RE.search(clean_t):
        return False
    # Also catch explicit stock/market recaps hiding in summary
    if summary and re.search(r"恒生指数|恒生科技指数|上证指数收|深成指收|纳斯达克收|A股收评|港股收盘", summary):
        return False
    blob = f"{clean_t} {summary[:220]}"
    if not _TECH_ALLOW_RE.search(blob):
        return False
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

    ta = _clean_headline(a.get("raw_title") or a.get("headline_zh") or "")
    tb = _clean_headline(b.get("raw_title") or b.get("headline_zh") or "")
    if not ta or not tb:
        return False
    tal = ta.lower()
    tbl = tb.lower()
    if tal == tbl or (len(tal) >= 12 and (tal in tbl or tbl in tal)):
        return True

    ea = str(a.get("entity") or "")
    eb = str(b.get("entity") or "")
    da = parse_iso_datetime(str(a.get("occurred_at") or ""))
    db = parse_iso_datetime(str(b.get("occurred_at") or ""))
    within_72h = da is None or db is None or abs((da - db).total_seconds()) <= 72 * 3600

    # 2. Canonical product/model key within 72h (merges all 5 GPT-Ada / Hy-World 3 / Kimi K3.2 Flash / Starship posts!)
    ca = _canonical_product_key(ea, f"{ta} {a.get('highlight_token') or ''}")
    cb = _canonical_product_key(eb, f"{tb} {b.get('highlight_token') or ''}")
    if ca and cb and ca == cb and within_72h:
        return True

    # 3. Token Jaccard similarity
    sa = _token_set(ta)
    sb = _token_set(tb)
    if sa and sb:
        jac = len(sa & sb) / float(len(sa | sb))
        if jac >= 0.48:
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
        if ent_low not in title_en.lower() and ent_low not in title_zh.lower():
            return False
    return True


def _summary_matches_entity(entity: str, summary: str, title: str) -> bool:
    if not summary:
        return False
    ent = (entity or "").strip()
    if ent == "OpenAI" and re.search(r"\b(?:anthropic|claude)\b", summary, re.I) and not re.search(r"\b(?:openai|gpt)\b", summary, re.I):
        return False
    if ent == "Anthropic" and re.search(r"\bgpt[\s-]*ada\b", summary, re.I) and not re.search(r"\bclaude\b", summary, re.I):
        return False
    if ent == "Tencent" and re.search(r"fireworks\s+ai", summary, re.I) and "hy4" not in title.lower():
        return False
    return True


def _deterministic_item_from_cluster(cl: Dict[str, Any]) -> Dict[str, Any]:
    raw_t = _clean_headline(cl.get("raw_title") or "")
    raw_en = _clean_headline(cl.get("raw_title_en") or "")
    raw_sum = _strip_emoji(cl.get("raw_summary") or "")
    summary = raw_sum if _summary_matches_entity(str(cl.get("entity") or ""), raw_sum, raw_t) else ""
    summary_en = _strip_emoji(cl.get("raw_summary_en") or "")
    entity = str(cl.get("entity") or _infer_entity(f"{raw_t} {raw_en}"))
    domain = str(cl.get("domain") or _infer_domain(f"{raw_t} {raw_en} {summary}"))
    if domain not in _VALID_DOMAINS:
        domain = "ai_model"
    region = _infer_region(entity, f"{raw_t} {raw_en} {summary}", str(cl.get("region") or ""))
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
            item["region"] = _infer_region(str(item.get("entity") or cl["entity"]), f"{item.get('headline_zh','')} {item.get('detail_zh','')}", str(item.get("region") or cl["region"]))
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

    targets = uncached[:40]
    chunk_size = 10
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
            "你是镜信「科技圈每日总结」主编。请把下面科技候选新闻提炼成极简、利落、绝不重复的【硬科技突破时间线】。\n"
            "风格参考示例：\n"
            "- OpenAI放出实时对话模型「GPT-Live-1.2」\n"
            "- Google发布下一代Flash级模型「Gemini Helium」\n"
            "- SpaceX V3 助推器首次被塔臂接住\n"
            "- Figure 公布训练场「The Loop」：400台机器人协同学习\n"
            "铁律要求：\n"
            "1. 保留所有真实科技/AI/大模型/智能体/开源/航天/机器人/芯片/硬件的新发布、预览与重大技术里程碑（通常每10条候选保留3~8条）。\n"
            "2. 严格剔除以下内容（绝不能放进 items）：任何股票/指数/涨跌/市值/财报；任何政治/制裁/出口管制/中美博弈/国台办/民进党/政策补贴；任何高管吐槽/八卦/呼吁放慢；任何排行榜/实测对比/假期活动/促销/币圈机器人/用户小demo。\n"
            "3. 同一模型或同一件事（例如 GPT-Ada、Claude 5.6、Kimi K3.2 Flash、Hy-World 3、SpaceX 星舰回收）必须合并成 1 条，并在 merged_ids 列出其余 id。\n"
            "4. headline_zh 严格 10~32 字，核心产品/模型名用「...」包裹，禁止标题党、截断省略号和 Emoji。\n"
            "5. headline_en 必须与 headline_zh 严格对应的简洁英文短句，不含中文。\n"
            "6. detail_zh (45~120字) 必须写出具体规格/能力/开放范围，严禁照抄标题；detail_en 对应英文。\n"
            "7. breakthrough_zh (1句话) 点破技术突破点；breakthrough_en 对应英文。\n"
            "8. region 严格规定：china 包含中国大陆、中国台湾（台积电 TSMC、联发科 MediaTek 等）、中国香港、中国澳门及所有中国企业/城市；global 仅限中国以外的海外机构。\n"
            "9. domain 只能取 ai_model | agent_oss | aerospace | robotics | chips_hw | science（robotics 仅限实体人形/机械臂/具身机器人）。\n"
            "10. importance 只能取 milestone | notable。\n"
            f"当前时间：{generated_at_iso}\n"
            f"候选列表：{compact_in}\n"
            "只输出严格合法的 JSON 对象（所有键名与字符串必须使用双引号）：\n"
            '{"items":[{"primary_id":"","merged_ids":[],"entity":"","region":"global","highlight_token":"","domain":"ai_model","importance":"milestone","headline_zh":"","headline_en":"","detail_zh":"","detail_en":"","breakthrough_zh":"","breakthrough_en":""}]}'
        )
        res = call_gemini_json(
            scope="tech_daily",
            prompt=prompt,
            models=("gemini-4-helium", "gemini-3.8-flash", "gemini-3.5-flash-lite", "gemini-2.5-flash"),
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
        # Retry failed chunk once at lower temperature with alternate model order
        if item_list is None:
            res = call_gemini_json(
                scope="tech_daily",
                prompt=prompt,
                models=("gemini-4-helium", "gemini-3.8-flash", "gemini-2.5-flash", "gemini-3.5-flash-lite"),
                temperature=0.1,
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
                if not hz or _HARD_BAN_RE.search(hz):
                    continue
                he = _strip_emoji(raw_out.get("headline_en") or "")
                dz = _strip_emoji(raw_out.get("detail_zh") or "")
                de = _strip_emoji(raw_out.get("detail_en") or "")
                bz = _strip_emoji(raw_out.get("breakthrough_zh") or "")
                be = _strip_emoji(raw_out.get("breakthrough_en") or "")
                dom = str(raw_out.get("domain") or base_cl["domain"]).strip().lower()
                if dom not in _VALID_DOMAINS:
                    dom = base_cl["domain"]
                if dom == "robotics" and not _PHYSICAL_ROBOTICS_RE.search(f"{hz} {dz} {he}"):
                    dom = _infer_domain(f"{hz} {dz} {he}")
                imp = str(raw_out.get("importance") or "notable").strip().lower()
                ent = _strip_emoji(raw_out.get("entity") or base_cl["entity"])[:28] or base_cl["entity"]
                if ent == "Kimi":
                    ent = "Moonshot"
                reg_raw = str(raw_out.get("region") or "").strip().lower()
                reg = _infer_region(ent, f"{hz} {dz} {he}", reg_raw if reg_raw in ("china", "global") else base_cl["region"])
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

    # NEVER dump raw uncurated deterministic overflow when LLM curation ran!
    return list(results_map.values()), meta


def _final_dedup_and_gate(items: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Final safety gate: ban stock/political/ranking leaks, collapse canonical product duplicates, enforce region."""
    filtered: List[Dict[str, Any]] = []
    for it in items:
        if not isinstance(it, dict):
            continue
        hz = _strip_emoji(it.get("headline_zh") or "")
        dz = _strip_emoji(it.get("detail_zh") or "")
        if not hz or _HARD_BAN_RE.search(hz):
            continue
        if dz and re.search(r"恒生指数|恒生科技指数|上证指数收|深成指收|纳斯达克收|A股收评|港股收盘", dz):
            continue
        ent = _strip_emoji(it.get("entity") or "") or _infer_entity(f"{hz} {it.get('headline_en') or ''}")
        if ent == "Kimi":
            ent = "Moonshot"
        it["entity"] = ent
        it["region"] = _infer_region(ent, f"{hz} {dz} {it.get('headline_en') or ''}", str(it.get("region") or ""))
        if it.get("domain") == "robotics" and not _PHYSICAL_ROBOTICS_RE.search(f"{hz} {dz} {it.get('headline_en') or ''}"):
            it["domain"] = _infer_domain(f"{hz} {dz} {it.get('headline_en') or ''}")
        filtered.append(it)

    # Prefer richer curated descriptions when merging
    filtered.sort(
        key=lambda x: (
            1 if ("点击原文" not in (x.get("breakthrough_zh") or "") and "详情见原始" not in (x.get("breakthrough_zh") or "") and "建议核查原文" not in (x.get("breakthrough_zh") or "")) else 0,
            len(str(x.get("detail_zh") or "")),
            int(x.get("source_count") or 1),
        ),
        reverse=True,
    )
    out: List[Dict[str, Any]] = []
    for it in filtered:
        probe = {
            "raw_title": str(it.get("headline_zh") or ""),
            "highlight_token": str(it.get("highlight_token") or ""),
            "entity": str(it.get("entity") or ""),
            "occurred_at": str(it.get("occurred_at") or ""),
            "sources": it.get("sources") or [],
        }
        dup = next(
            (
                cur
                for cur in out
                if _are_similar_candidates(
                    {
                        "raw_title": str(cur.get("headline_zh") or ""),
                        "highlight_token": str(cur.get("highlight_token") or ""),
                        "entity": str(cur.get("entity") or ""),
                        "occurred_at": str(cur.get("occurred_at") or ""),
                        "sources": cur.get("sources") or [],
                    },
                    probe,
                )
            ),
            None,
        )
        if dup is None:
            out.append(it)
        else:
            dup["sources"] = _merge_sources(dup.get("sources") or [], it.get("sources") or [])
            dup["source_count"] = max(1, len(dup["sources"]))
            d_cur = parse_iso_datetime(str(dup.get("occurred_at") or ""))
            d_new = parse_iso_datetime(str(it.get("occurred_at") or ""))
            if d_new and (d_cur is None or d_new < d_cur):
                dup["occurred_at"] = it["occurred_at"]
            if not dup.get("event_id") and it.get("event_id"):
                dup["event_id"] = it["event_id"]
            if len(str(it.get("detail_zh") or "")) > len(str(dup.get("detail_zh") or "")) and str(it.get("detail_zh") or "") != str(it.get("headline_zh") or ""):
                dup["detail_zh"] = it["detail_zh"]
                if it.get("detail_en"):
                    dup["detail_en"] = it["detail_en"]
    return out


def build_tech_daily_artifact(
    *,
    batch_id: str,
    generated_at_iso: str,
    cat_docs: Dict[str, dict],
    ai_progress_doc: Optional[Dict[str, Any]] = None,
    live_wire_doc: Optional[Dict[str, Any]] = None,
    base_dir: Path | str = ".",
) -> Dict[str, Any]:
    """Build rolling 14-day strictly curated tech-breakthrough timeline `data/tech_daily.json` (v2.0)."""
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
    ) -> None:
        clean_t = _clean_headline(title)
        if not _passes_strict_tech_gate(clean_t, summary):
            return
        real_iso = _earliest_valid_iso(timestamps)
        entity = _infer_entity(f"{clean_t} {title_en}")
        if entity == "Kimi":
            entity = "Moonshot"
        domain = _infer_domain(f"{clean_t} {title_en} {summary}")
        region = _infer_region(entity, f"{clean_t} {title_en} {summary}", region_hint)
        clean_srcs = _merge_sources([], sources)
        cand_en = _clean_headline(title_en) if title_en else ""
        if cand_en and not _en_looks_aligned(clean_t, cand_en, entity):
            cand_en = ""
        clean_sum = _strip_emoji(summary)[:220]
        if not _summary_matches_entity(entity, clean_sum, clean_t):
            clean_sum = ""

        if real_iso is not None:
            refined_iso = _refine_clock_time(real_iso, f"{clean_t} {clean_sum}")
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
                    "raw_summary": clean_sum,
                    "raw_summary_en": _strip_emoji(summary_en)[:260],
                    "is_first_hand": bool(is_first_hand),
                    "event_id": event_id,
                    "sources": clean_srcs,
                }
            )
        else:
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
                    "raw_summary": clean_sum,
                    "raw_summary_en": _strip_emoji(summary_en)[:260],
                    "is_first_hand": bool(is_first_hand),
                    "event_id": event_id,
                    "sources": clean_srcs,
                }
            )

    # 1. AI Progress timeline & companies (NO free pass — strict gate applies!)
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
            )

    # 2. All 4 Briefing categories (earliest real timestamp across event & sources, NEVER fetched_at)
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

    # Layer 1 canonical product/model & URL clustering on timestamped candidates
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
            if len(cand.get("raw_summary") or "") > len(matched.get("raw_summary") or "") and _summary_matches_entity(matched["entity"], cand.get("raw_summary") or "", matched["raw_title"]):
                matched["raw_summary"] = cand["raw_summary"]
            if not matched.get("event_id") and cand.get("event_id"):
                matched["event_id"] = cand["event_id"]
            if cand.get("is_first_hand"):
                matched["is_first_hand"] = True
            d_m = parse_iso_datetime(matched["occurred_at"])
            d_c = parse_iso_datetime(cand["occurred_at"])
            if d_c and (d_m is None or d_c < d_m):
                matched["occurred_at"] = cand["occurred_at"]

    # Enrich matching timestamped clusters with undated sources (WITHOUT altering occurred_at!)
    for uc in undated_cands:
        matched = next((cl for cl in clusters if _are_similar_candidates(cl, uc)), None)
        if matched is not None:
            matched["sources"] = _merge_sources(matched["sources"], uc["sources"])
            if not matched.get("event_id") and uc.get("event_id"):
                matched["event_id"] = uc["event_id"]
            if len(uc.get("raw_summary") or "") > len(matched.get("raw_summary") or "") and _summary_matches_entity(matched["entity"], uc.get("raw_summary") or "", matched["raw_title"]):
                matched["raw_summary"] = uc["raw_summary"]

    clusters.sort(key=lambda c: c["occurred_at"], reverse=True)
    curated_new, llm_meta = _curate_with_llm(clusters[:80], root=root, generated_at_iso=generated_at_iso)

    # Merge only existing schema v2.0 items (completely purging stale v1.x records!)
    existing_doc = load_json_if_exists(root / "data" / "tech_daily.json", default={}) or {}
    combined_items: List[Dict[str, Any]] = list(curated_new)
    if (
        isinstance(existing_doc, dict)
        and str(existing_doc.get("schema_version") or "").startswith("2.0")
        and isinstance(existing_doc.get("items"), list)
    ):
        for old_it in existing_doc["items"]:
            if not isinstance(old_it, dict) or not old_it.get("headline_zh"):
                continue
            occ = str(old_it.get("occurred_at") or "")
            if occ[:10] < cutoff_iso:
                continue
            combined_items.append(old_it)

    combined_items = _final_dedup_and_gate(combined_items)
    combined_items.sort(key=lambda x: str(x.get("occurred_at") or ""), reverse=True)
    combined_items = combined_items[:180]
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
