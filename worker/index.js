/*
 * Vitual XRing 账户 API
 *
 * 8.0 起账户数据默认存放在 Workers KV（ACCOUNTS_KV）里，不再依赖公开的 account.json：
 *   首次读取时如果 KV 是空的，会自动把仓库里的 account.json 导入 KV，
 *   然后（MIGRATE_DELETE_REPO_FILE 未关闭时）删除仓库中的那份公开文件。
 *   未绑定 ACCOUNTS_KV 时退回 7.0 的行为（直接读写仓库里的 account.json）。
 *
 * 9.0 新增完整聊天室：聊天记录同样存在 KV，实时消息由 ChatHub（Durable Object）
 * 通过 WebSocket 推送；图片 / 文件在 KV 里保留 14 天。
 *
 * 9.1 把「解散群聊」做成只读保留：群主 / 站主解散后群聊标记 dissolved，
 * 历史消息仍然可以查看，但不能再发消息、改名、加人、改公告；
 * 成员可以自己从会话列表删除这个只读会话。
 *
 * 1.2.0 安全修复：
 *   - 附件只允许 png/jpeg/gif/webp 内联，其余按 attachment 下载（防同源存储型 XSS）
 *   - /api/me/purchase 的价格与库存由服务端按 shop.json 决定，忽略客户端 amount
 *   - 邀请码改用 CSPRNG，邀请 / 群号加入接口限流
 *   - 管理员登录名不可被注册或改名占用，/api/admin/accounts 不再返回明文密码
 *   - 密码改用 PBKDF2-SHA256 哈希存储，旧明文密码在首次登录成功后就地升级
 *   - 写账户前向 Durable Object AccountsLock 申请写锁，避免跨 isolate 并发覆盖余额
 *   - 未捕获异常不再把内部信息回给客户端
 *
 * 1.3.0 修复已知问题（#2）：
 *   - 前端聊天室改用 visualViewport 计算高度，修 iPad / iPhone 上消息区没有滚动条、
 *     输入框被顶到屏幕外的问题（服务端接口未变，只同步版本号便于前端校验）
 *
 * 1.4.0：
 *   - 面对面加群（4 / 8 位邀请码与群号）不再按 IP 限流
 *   - 管理员接口返回账户当前密码：密码仍是 PBKDF2 哈希，另存 AES-GCM 加密副本
 *     passwordSealed（密钥来自 secret PASSWORD_VIEW_KEY），登录 / 改密 / 建号时自动维护
 *
 * 1.5.0：
 *   - 聊天室 mention（@ 提及）：消息携带 mentions（只保留本会话成员），
 *     会话列表新增 mentionUnread（未读里 @ 我的条数）
 *
 * 2.1.0：
 *   - 礼品兑换码：站主创建 VTX / 实物礼品码，用户通过 /api/me/redeem 兑换；
 *     兑换码单次使用，记录在 KV 的 gift:codes，余额写入复用 commitAccounts 写锁
 *
 * 3.1.0：
 *   - 分享生态：Vimidi（MIDI）、VMusic（音乐）、Viratch（Scratch 作品）、
 *     AUDIV（语音会议）、ViStyle（CSS 样式包）、VClang（C++ 项目）、Vitx 动态；
 *     统一 /api/social/*（见 social.js），聊天 / 私聊 / 视频评论 / 动态会把站内链接
 *     自动识别成分享卡片（消息里保存快照）；
 *   - 动态：支持图文、点赞、评论、转发；评论同样自动识别链接；
 *   - AUDIV 使用 MeetingHub Durable Object 转发 WebRTC 信令（不保存音视频）；
 *   - 样式包 / C++ 作品支持作者定价，购买记录写入账户 library（与余额同一次写锁）。
 *
 * 3.2.0：
 *   - 分享视频：Vitx 视频链接（vitxvideo.html?videoid=）自动生成播放卡片；
 *   - 分享聊天记录：把选中的消息做成只读快照，生成 chat-record.html?id=rec_xxx
 *     链接，可在聊天 / 私聊 / Vitx 评论 / 动态里自动识别；作者可删除。
 *
 * 3.3.0：
 *   - 登录位置从 manager.html 拆到 loginplaces.html（API 不变）；
 *   - 群公告可以关闭，关闭状态按当前公告文本保存；
 *   - 聊天室新增「附近」：用户主动定位后，可发现 10km 内最近 30 分钟共享位置的账户。
 *
 * 3.3.1：
 *   - 账户页顶部栏移除「登录位置」，入口移到「提款」与「交易记录」之间的快捷行。
 *
 * 5.1.0：
 *   - 商店新增 XOS 虚拟云电脑分类与 4 个版本授权；
 *   - 购买 XOS 后把授权写入账户 xos 字段，按版本解锁应用与刷新率；
 *   - XOS 是浏览器端虚拟桌面，不是真实远程虚拟机。
 *
 * 5.2.0：
 *   - XOS PC 26H2 四版本（Home / Personal / Professional / CE Community Edition）；
 *   - XOS1 同版本升级 XOS2 只扣 25 VTX；
 *   - 文件资源管理器路径导航、VBrowser 高度与 CE 全称修复。
 *
 * 5.3.0：
 *   - XOS 文件保存到 Workers KV（xos:file / xos:files），支持跨设备同步；
 *   - 单文件 8 MB、账户 100 MB、最多 500 个文件，仅 XOS 授权账户可用。
 *
 * 5.4.0：
 *   - 同一账户可购买多台 XOS（xosDevices），保留当前激活设备 xos；
 *   - XOS 顶栏设备选择器；同版本 V1→V2 仍只扣 25 VTX。
 *
 * 5.4.1：
 *   - 商店 XOS 分类按最新代际优先排序（26H2 在 26H1 上方）。
 *
 * 5.5.0：
 *   - XOS 顶栏和开始菜单增加「返回主页」入口。
 *
 * 15.1.0：
 *   - 新增 GameVersion / GameULTRA / GameMAX 三台高性能 XOS；
 *   - GameMAX 1500–30000fps 极端刷新率提示。
 *
 * 15.1.0：
 *   - 修复旧缓存页面把 GameMAX 识别成 Home；未知版本按 rank 回退 CE；
 *   - XOS 页面增加版本守卫与 no-cache meta。
 *
 * 环境变量（wrangler.toml 的 [vars]）：
 *   REPO / BRANCH / PATH        迁移数据源（旧的 account.json）
 *   ALLOWED_ORIGINS             允许跨域的站点，逗号分隔，"*" 为任意
 *   TOKEN_TTL_SECONDS           登录 token 有效期（秒）
 *   CACHE_TTL_SECONDS           旧模式（GitHub）下 account.json 的内存缓存时间（秒）
 *   ADMIN_ACCOUNT               拥有管理权限的登录名，默认 Kitawaga
 *   MIGRATE_DELETE_REPO_FILE    迁移后是否删除仓库里的 account.json，默认 true
 *   MIRROR_TO_GITHUB            是否把 KV 数据镜像回仓库 account.json，默认 false
 *   CHAT_ENABLED                是否开放聊天室接口，9.0 起默认 true
 *   VIDEO_GH_REPO               1.7.2：视频文件存进哪个仓库的 Release，默认取 REPO；
 *                               填 "off" 可以强制把文件留在 KV
 *
 * 绑定：
 *   ACCOUNTS_KV                 Workers KV：账户 + 聊天记录 + 聊天媒体
 *   CHAT                        Durable Object（class_name = ChatHub）：WebSocket 实时推送
 *   VIDEO_BUCKET                （可选）R2 桶：视频文件。不绑就依次退到 GitHub Release、KV
 *
 * 机密（wrangler secret put）：
 *   GITHUB_TOKEN                迁移 / 镜像 / 1.7.2 视频存储都需要仓库 Contents 读写权限
 *   SIGNING_SECRET              签发 token 的 HMAC 密钥（必填）
 *   PASSWORD_VIEW_KEY           （可选，1.4.0）给管理员看的密码副本加密密钥；不配就不存副本
 */

import { createUno, UNO_VERSION } from "./uno.js";
import { MeetingHub } from "./meeting.js";
import { routeSocial, resolveTextCard, socialBase, SOCIAL_VERSION } from "./social.js";
import { routeVord, VORD_VERSION } from "./vord.js";
import { routeVpan, VPAN_VERSION } from "./vpan.js";
import { routeVdex, VDEX_VERSION } from "./vdex.js";
import { serveVtoyPage, serveVdexPage } from "./site-hosting.js";
import { routeBank } from "./bank.js";
import { MEMBERSHIP_TIERS, grantMembership, membershipTier, membershipView } from "./membership.js";
import { routeVtoy, VTOY_VERSION } from "./vtoy.js";

const VERSION = "15.1.0";
const DEFAULT_REPO = "Caldson/Vitual-XRing";
const DEFAULT_BRANCH = "main";
const DEFAULT_PATH = "account.json";
const DEFAULT_TTL = 43200;
const DEFAULT_CACHE_TTL = 20;
const DEFAULT_ADMIN_ACCOUNT = "Kitawaga";
const STORE_KEY = "accounts";
const MIGRATED_KEY = "migrated-from-github";
const ADMIN_LOG_KEY = "admin-log";
const ADMIN_LOG_LIMIT = 200;
/* 2.1.0：礼品兑换码 */
const GIFT_CODES_KEY = "gift:codes";
const GIFT_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const GIFT_CODE_GROUPS = 4;
const GIFT_CODE_GROUP_LENGTH = 5;
const GIFT_CODE_LENGTH = GIFT_CODE_GROUPS * GIFT_CODE_GROUP_LENGTH;
const GIFT_MAX_CREATE_COUNT = 20;
const GIFT_NAME_MAX = 60;
const GIFT_DESCRIPTION_MAX = 200;
const GIFT_REDEEM_WINDOW_MS = 60 * 1000;
const GIFT_REDEEM_MAX_ATTEMPTS = 10;
const MEMORY_TTL_MS = 5 * 1000;
const LOGIN_HISTORY_LIMIT = 20;
const CHAT_VERSION = "15.1.0";
const CHAT_MESSAGE_LIMIT = 300;
/* 1.7.3：取消 500 字限制。只保留 KV 单值的安全阈值：单条 256 KB、单个会话 6M 字符。 */
const CHAT_TEXT_MAX_BYTES = 256 * 1024;
const CHAT_MESSAGES_MAX_CHARS = 6 * 1000 * 1000;
const CHAT_SYSTEM_TEXT_MAX = 500;
/* 1.4.0：聊天室全部去掉按 IP 限流（发言 / 正在输入 / 上传媒体），删除了 CHAT_*_WINDOW_MS / CHAT_*_MAX_ATTEMPTS */
const CHAT_RECALL_WINDOW_MS = 2 * 60 * 1000;
const CHAT_MEDIA_TTL_SECONDS = 14 * 24 * 60 * 60;
const CHAT_MEDIA_MAX_BYTES = 4 * 1024 * 1024;
const CHAT_PAGE_LIMIT = 50;
const CHAT_SEARCH_LIMIT = 50;
const CHAT_GROUP_MAX_MEMBERS = 200;
const CHAT_GROUP_NAME_MAX = 24;
const CHAT_ANNOUNCEMENT_MAX = 1000;
const CHAT_ALIAS_MAX = 20;
const CHAT_NOTE_MAX = 100;
const CHAT_INDEX_LIMIT = 2000;
const CHAT_CONVERSATION_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;
const CHAT_MESSAGE_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const CHAT_MEDIA_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const CHAT_PUBLIC_GROUPS = [
    { id: "general", name: "大厅", description: "所有人都可以发言的公共频道" },
    { id: "trade", name: "交易", description: "VTX 交易与商店相关讨论" },
    { id: "help", name: "求助", description: "遇到问题可以在这里提问" }
];
const CHAT_PUBLIC_GROUPS_KEY = "chat:public-groups";
const CHAT_PUBLIC_DESCRIPTION_MAX = 200;
const CHAT_PUBLIC_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,39}$/;
/* 1.0.0：账号 UID、群号、建群邀请码、拼手速红包 */
const CHAT_UID_START = 100001;
const CHAT_GROUP_NUMBER_MIN = 10000000;
const CHAT_GROUP_NUMBER_MAX = 99999999;
const CHAT_INVITE_PATTERN_4 = /^\d{4}$/;
const CHAT_INVITE_PATTERN_8 = /^\d{8}$/;
const CHAT_INVITE_TTL_SECONDS = 24 * 60 * 60;
const CHAT_INVITE_MAX_PARTICIPANTS = 100;
const CHAT_REDPACKET_MAX_CENTS = 20000000;
const CHAT_REDPACKET_ALLOW_LIMIT = 200;
const CHAT_REDPACKET_TTL_MS = 24 * 60 * 60 * 1000;
/* 1.7.3：聊天室转账（先扣款，收款人点「收款」后到账，24 小时未收可退回） */
const CHAT_TRANSFER_TTL_MS = 24 * 60 * 60 * 1000;
const CHAT_TRANSFER_NOTE_MAX = 100;
const CHAT_INDEX_KEY = "chat:index";
/* 3.2.0：聊天记录分享 */
const CHAT_RECORD_PREFIX = "chat:record:";
const CHAT_RECORD_ID_PATTERN = /^rec_[A-Za-z0-9_-]{4,32}$/;
const CHAT_RECORD_MAX_MESSAGES = 50;
const CHAT_RECORD_TITLE_MAX = 40;
/* 3.3.0：周边的人（只保存 30 分钟、约 100 米精度的位置） */
const CHAT_LOCATION_PREFIX = "chat:location:";
const CHAT_LOCATION_TTL_SECONDS = 30 * 60;
const CHAT_NEARBY_RADIUS_KM = 10;
const CHAT_NEARBY_MAX_ACCOUNTS = 500;
const CHAT_NEARBY_MAX_RESULTS = 100;
const nearbyAttempts = new Map();
/* 5.3.0：XOS 文件同步（Workers KV，按账户隔离） */
const XOS_FILE_PREFIX = "xos:file:";
const XOS_INDEX_PREFIX = "xos:files:";
const XOS_FILE_MAX_BYTES = 8 * 1024 * 1024;
const XOS_FILE_QUOTA_BYTES = 100 * 1024 * 1024;
const XOS_FILE_MAX_COUNT = 500;
const XOS_FILE_ID_PATTERN = /^f_[A-Za-z0-9_-]{4,32}$/;
const XOS_FILE_PATH_MAX = 240;
const LOGIN_WINDOW_MS = 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;
const WRITE_WINDOW_MS = 60 * 1000;
const WRITE_MAX_ATTEMPTS = 60;
const MAX_DATA_BYTES = 32 * 1024;
const MAX_KEYS_PER_WRITE = 20;
const KEY_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
const GAME_PATTERN = /^[A-Za-z0-9_.\-\u4e00-\u9fff ]{1,32}$/;
const MAX_GAMES = 20;
const RECEIPT_CODE_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const TRADE_WINDOW_MS = 60 * 1000;
const TRADE_MAX_ATTEMPTS = 20;
const REGISTER_WINDOW_MS = 60 * 1000;
const REGISTER_MAX_ATTEMPTS = 5;
const MAX_ACCOUNTS = 500;
const LOGIN_NAME_PATTERN = /^\S{2,20}$/;
const MIN_PASSWORD_LENGTH = 6;
const MAX_USERNAME_LENGTH = 24;
const MAX_TRADE_CENTS = 100000000;
const MAX_PARTY_LENGTH = 40;
const MAX_DESCRIPTION_LENGTH = 200;
const MAX_TRADE_NAME_LENGTH = 20;
/* 1.2.0：商品价格与库存由服务端决定，最多一次买 999 件 */
const DEFAULT_SITE_ORIGIN = "https://xsmmc.caldson.us.ci";
const SHOP_CACHE_TTL_MS = 30 * 1000;
const SHOP_MAX_QUANTITY = 999;
/* 15.1.0：同捆包与商铺申请 */
const SHOP_APPLICATIONS_KEY = "shop:applications";
const SHOPS_KEY = "shops";
const SHOP_APPLICATION_MAX = 500;
const SHOP_APPLICATION_NAME_MAX = 40;
const SHOP_APPLICATION_DESCRIPTION_MAX = 500;
const MERCHANT_PRODUCTS_KEY = "merchant:products";
const MERCHANT_PRODUCT_MAX = 2000;
const MERCHANT_PRODUCT_NAME_MAX = 60;
const MERCHANT_PRODUCT_DESCRIPTION_MAX = 500;
const MERCHANT_PRODUCT_CATEGORY_MAX = 30;
/* 1.4.0：面对面加群（4 / 8 位邀请码与群号）不再按 IP 限流，删除了原来的 INVITE_* 节流 */
/* 1.2.0：聊天附件只允许这些类型内联显示，其余一律按下载处理 */
const CHAT_MEDIA_INLINE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
/* 1.8.0：音乐文件可以直接在聊天室播放。音频单文件放宽到 20 MB，其它文件仍是 4 MB。 */
const CHAT_MEDIA_AUDIO_MAX_BYTES = 20 * 1024 * 1024;
const CHAT_MEDIA_AUDIO_EXTENSIONS = {
    mp3: "audio/mpeg",
    mp2: "audio/mpeg",
    m4a: "audio/mp4",
    m4b: "audio/mp4",
    aac: "audio/aac",
    wav: "audio/wav",
    wave: "audio/wav",
    flac: "audio/flac",
    ogg: "audio/ogg",
    oga: "audio/ogg",
    opus: "audio/ogg",
    weba: "audio/webm",
    mka: "audio/x-matroska",
    wma: "audio/x-ms-wma",
    aif: "audio/aiff",
    aiff: "audio/aiff",
    alac: "audio/mp4",
    mid: "audio/midi",
    midi: "audio/midi",
    amr: "audio/amr",
    ape: "audio/x-ape"
};

function chatMediaExtension(name) {
    const match = /\.([A-Za-z0-9]{1,8})$/.exec(String(name || ""));
    return match ? match[1].toLowerCase() : "";
}

function chatAudioMimeForName(name) {
    return CHAT_MEDIA_AUDIO_EXTENSIONS[chatMediaExtension(name)] || "";
}

function isChatAudioType(type) {
    return /^audio\/[a-z0-9.+-]+$/i.test(String(type || ""));
}

function storedChatMediaType(declaredType, name) {
    const type = String(declaredType || "").toLowerCase();
    if (CHAT_MEDIA_INLINE_TYPES.has(type)) {
        return type;
    }
    if (isChatAudioType(type)) {
        return type;
    }
    return chatAudioMimeForName(name) || "application/octet-stream";
}

const loginAttempts = new Map();
const writeAttempts = new Map();
const tradeAttempts = new Map();
const giftRedeemAttempts = new Map();
const registerAttempts = new Map();
const adminAttempts = new Map();

class HttpError extends Error {
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

function encodeBase64Url(bytes) {
    let binary = "";
    for (const byte of bytes) {
        binary += String.fromCharCode(byte);
    }
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeBase64Url(text) {
    const normalized = String(text).replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
}

function decodeBase64Text(value) {
    const binary = atob(String(value || "").replace(/\s/g, ""));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
    }
    return new TextDecoder().decode(bytes);
}

function encodeBase64Text(text) {
    const bytes = new TextEncoder().encode(text);
    let binary = "";
    for (const byte of bytes) {
        binary += String.fromCharCode(byte);
    }
    return btoa(binary);
}

function encodeJson(value) {
    return encodeBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

function decodeJson(text) {
    return JSON.parse(new TextDecoder().decode(decodeBase64Url(text)));
}

function timingSafeEqual(left, right) {
    const a = String(left ?? "");
    const b = String(right ?? "");
    let diff = a.length ^ b.length;
    const length = Math.max(a.length, b.length);
    for (let index = 0; index < length; index += 1) {
        diff |= (a.charCodeAt(index) || 0) ^ (b.charCodeAt(index) || 0);
    }
    return diff === 0;
}

/* ───────── 1.2.0：密码哈希（PBKDF2-SHA256，每账户独立盐） ───────── */

const PASSWORD_SCHEME = "pbkdf2-sha256";
const PASSWORD_ITERATIONS = 100000;
const PASSWORD_SALT_BYTES = 16;
const PASSWORD_KEY_BITS = 256;

function isPasswordHashed(value) {
    return typeof value === "string" && value.startsWith(`${PASSWORD_SCHEME}$`);
}

async function pbkdf2Bits(password, salt, iterations) {
    const key = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(String(password ?? "")),
        "PBKDF2",
        false,
        ["deriveBits"]
    );
    const bits = await crypto.subtle.deriveBits(
        { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
        key,
        PASSWORD_KEY_BITS
    );
    return new Uint8Array(bits);
}

/* 1.4.0：账号修改页需要显示账户当前密码。
   密码本体仍是 PBKDF2 哈希（不可逆），另外存一份 AES-GCM 加密副本 passwordSealed：
   密钥由 secret PASSWORD_VIEW_KEY 经 SHA-256 派生，只有管理员接口会解密返回；
   没配置这个 secret 时不会写副本，接口返回 password: null。 */
const PASSWORD_VIEW_PREFIX = "aes-gcm";
const PASSWORD_VIEW_IV_BYTES = 12;

async function passwordViewKey(env) {
    const raw = String((env && env.PASSWORD_VIEW_KEY) || "");
    if (!raw) {
        return null;
    }
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
    return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

async function sealPassword(env, password) {
    const key = await passwordViewKey(env);
    if (!key) {
        return null;
    }
    const iv = crypto.getRandomValues(new Uint8Array(PASSWORD_VIEW_IV_BYTES));
    const sealed = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv },
        key,
        new TextEncoder().encode(String(password ?? ""))
    );
    return `${PASSWORD_VIEW_PREFIX}$${encodeBase64Url(iv)}$${encodeBase64Url(new Uint8Array(sealed))}`;
}

async function openPassword(env, sealed) {
    const value = String(sealed ?? "");
    if (!value.startsWith(`${PASSWORD_VIEW_PREFIX}$`)) {
        return null;
    }
    const parts = value.split("$");
    if (parts.length !== 3 || !parts[1] || !parts[2]) {
        return null;
    }
    const key = await passwordViewKey(env);
    if (!key) {
        return null;
    }
    try {
        const plain = await crypto.subtle.decrypt(
            { name: "AES-GCM", iv: decodeBase64Url(parts[1]) },
            key,
            decodeBase64Url(parts[2])
        );
        return new TextDecoder().decode(plain);
    } catch (error) {
        /* 换过 PASSWORD_VIEW_KEY 后旧副本解不开，按「没有记录」处理 */
        return null;
    }
}

async function hashPassword(password) {
    const salt = crypto.getRandomValues(new Uint8Array(PASSWORD_SALT_BYTES));
    const derived = await pbkdf2Bits(password, salt, PASSWORD_ITERATIONS);
    return `${PASSWORD_SCHEME}$${PASSWORD_ITERATIONS}$${encodeBase64Url(salt)}$${encodeBase64Url(derived)}`;
}

/* 兼容旧数据：还没哈希的记录用明文比对，登录成功后由调用方就地升级 */
async function verifyPasswordValue(stored, password) {
    const value = String(stored ?? "");

    if (!isPasswordHashed(value)) {
        return timingSafeEqual(value, String(password ?? ""));
    }

    const parts = value.split("$");
    const iterations = Number(parts[1]);
    if (parts.length !== 4 || !Number.isFinite(iterations) || iterations <= 0 || !parts[2] || !parts[3]) {
        return false;
    }

    const derived = await pbkdf2Bits(password, decodeBase64Url(parts[2]), iterations);
    return timingSafeEqual(encodeBase64Url(derived), parts[3]);
}

async function hmac(secret, data) {
    const key = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
    );
    const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
    return encodeBase64Url(new Uint8Array(signature));
}

async function signToken(payload, secret) {
    const body = encodeJson(payload);
    return `${body}.${await hmac(secret, body)}`;
}

async function verifyToken(token, secret) {
    const [body, signature] = String(token || "").split(".");
    if (!body || !signature || !secret) {
        return null;
    }

    const expected = await hmac(secret, body);
    if (!timingSafeEqual(signature, expected)) {
        return null;
    }

    try {
        const payload = decodeJson(body);
        if (!payload || typeof payload.sub !== "string" || !payload.exp) {
            return null;
        }
        if (payload.exp < Math.floor(Date.now() / 1000)) {
            return null;
        }
        return payload;
    } catch (error) {
        return null;
    }
}

function publicAccount(account) {
    const source = account && typeof account === "object" ? account : {};
    return {
        uid: Number(source.uid) || 0,
        username: source.username || "",
        money: source.money || "0.00",
        trades: Array.isArray(source.trades) ? source.trades : [],
        data: source.data && typeof source.data === "object" && !Array.isArray(source.data) ? source.data : {},
        membership: membershipView(source)
    };
}

/* ───────── 1.0.0：账号 UID ───────── */

function nextUidFrom(accounts) {
    let max = CHAT_UID_START - 1;
    for (const account of Object.values(accounts || {})) {
        const value = Number(account && account.uid);
        if (Number.isFinite(value) && value > max) {
            max = value;
        }
    }
    return max + 1;
}

/* 给缺失 UID 的账户补号；只在确实需要写入时才占用写锁 */
async function ensureAccountUids(env, logins) {
    if (!hasKv(env)) {
        return await loadAccounts(env);
    }
    const current = await loadAccounts(env);
    const targets = Array.isArray(logins) && logins.length ? logins : Object.keys(current);
    const missing = targets.filter((login) => current[login] && !Number(current[login].uid));
    if (!missing.length) {
        return current;
    }
    const saved = await withStoreLock(async () => {
        const fresh = await readKvAccounts(env);
        let seq = nextUidFrom(fresh);
        let changed = false;
        for (const login of missing) {
            if (fresh[login] && !Number(fresh[login].uid)) {
                fresh[login].uid = seq;
                seq += 1;
                changed = true;
            }
        }
        if (changed) {
            await env.ACCOUNTS_KV.put(STORE_KEY, JSON.stringify(fresh));
            writeMemory(env, fresh);
        }
        return fresh;
    });
    return saved;
}

function findLoginByUid(accounts, uid) {
    const target = Number(uid);
    if (!Number.isFinite(target) || target <= 0) {
        return "";
    }
    for (const [login, account] of Object.entries(accounts || {})) {
        if (Number(account && account.uid) === target) {
            return login;
        }
    }
    return "";
}

function loginHistoryOf(account) {
    const history = account && Array.isArray(account.loginHistory) ? account.loginHistory : [];
    return history.slice(-LOGIN_HISTORY_LIMIT);
}

// 15.1.0：XOS PC 第 5 代（V4 26H4）；云手机沿用 Home 26H3 V2.1 的第 3 代能力
function xosGenerationOf(value) {
    const generation = Number(value) || 1;
    if (generation >= 7) return 7;
    if (generation >= 6) return 6;
    if (generation >= 5) return 5;
    if (generation >= 4) return 4;
    if (generation === 3) return 3;
    if (generation === 2) return 2;
    return 1;
}

// 本人可见：额外带登录位置记录、已购买的分享作品
function xosDevicesOf(account) {
    const list = Array.isArray(account && account.xosDevices)
        ? account.xosDevices.filter((item) => item && typeof item === "object" && !Array.isArray(item))
        : [];
    const devices = list.map((item, index) => ({
        ...item,
        id: String(item.id || `xd_legacy_${index}_${Number(item.generation) || 1}`),
        generation: xosGenerationOf(item.generation),
        rank: Number(item.rank) || 0
    }));
    if (!devices.length && account && account.xos && typeof account.xos === "object" && !Array.isArray(account.xos)) {
        devices.push({
            ...account.xos,
            id: String(account.xos.id || "xd_legacy_active"),
            generation: Number(account.xos.generation) === 2 ? 2 : 1,
            rank: Number(account.xos.rank) || 0
        });
    }
    return devices;
}

function xosLicenseFromProduct(product, time, id, upgradedFrom) {
    return {
        id: String(id || `xd_${randomCode(9)}`),
        edition: product.xosEdition,
        name: product.name,
        rank: product.xosRank,
        generation: Number(product.xosGeneration) || 1,
        version: product.xosVersion || "",
        snapshot: product.xosSnapshot || "",
        languageSupport: Array.isArray(product.xosLanguageSupport) ? product.xosLanguageSupport : ["zh-CN"],
        productId: product.id,
        config: product.xosConfig,
        apps: product.xosApps,
        refreshRates: product.refreshRates,
        fpsWarning: Number(product.xosFpsWarning) || 0,
        fpsWarningMax: Number(product.xosFpsWarningMax) || 0,
        formFactor: product.xosFormFactor === "phone" ? "phone" : "",
        phonePro: product.xosPhonePro === true,
        fileSharing: String(product.xosFileSharing || ""),
        upgradedFrom: upgradedFrom || "",
        at: time
    };
}

function selfAccount(account) {
    const devices = xosDevicesOf(account);
    const active = devices.find((device) => account && device.id === account.xosDeviceId)
        || devices.find((device) => account && account.xos
            && device.productId === account.xos.productId
            && Number(device.at) === Number(account.xos.at))
        || devices[0]
        || null;
    return {
        ...publicAccount(account),
        loginHistory: loginHistoryOf(account),
        library: Array.isArray(account && account.library) ? account.library : [],
        xosApps: Array.isArray(account && account.xosApps)
            ? account.xosApps.filter((item) => item && typeof item === "object" && !Array.isArray(item))
            : [],
        xos: active,
        xosDevices: devices,
        bgm: account && account.bgm && typeof account.bgm === "object" ? {
            startedAt: Number(account.bgm.startedAt) || 0,
            lastAt: Number(account.bgm.lastAt) || 0,
            seconds: Number(account.bgm.seconds) || 0,
            earnedCents: Number(account.bgm.earnedCents) || 0
        } : null
    };
}

// 管理员可见：带收款码与当前密码（1.4.0 起解密 passwordSealed 返回，未配置密钥时为 null）
async function fullAccount(account, env) {
    return {
        ...selfAccount(account),
        hasPassword: Boolean(account && account.password),
        password: await openPassword(env, account && account.passwordSealed),
        receipt: account && account.receipt ? account.receipt : null
    };
}

async function fullAccountMap(accounts, env) {
    const entries = await Promise.all(
        Object.entries(accounts || {}).map(async ([login, account]) => [login, await fullAccount(account, env)])
    );
    return Object.fromEntries(entries);
}

function corsHeaders(env, request) {
    const configured = String(env.ALLOWED_ORIGINS || "*")
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
    const origin = request.headers.get("Origin") || "";
    const allowOrigin = configured.includes("*")
        ? "*"
        : (configured.includes(origin) ? origin : "");

    const headers = {
        "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
        "access-control-allow-headers": "authorization,content-type,x-file-name",
        "access-control-max-age": "86400",
        "vary": "origin",
        "x-content-type-options": "nosniff",
        "cache-control": "no-store"
    };

    if (allowOrigin) {
        headers["access-control-allow-origin"] = allowOrigin;
    }
    return headers;
}

function jsonResponse(data, status, headers) {
    return new Response(JSON.stringify(data), {
        status,
        headers: { "content-type": "application/json; charset=utf-8", ...headers }
    });
}

function githubHeaders(env) {
    const headers = {
        accept: "application/vnd.github+json",
        "user-agent": "vtx-api",
        "x-github-api-version": "2022-11-28"
    };
    if (env.GITHUB_TOKEN) {
        headers.authorization = `Bearer ${env.GITHUB_TOKEN}`;
    }
    return headers;
}

function repoConfig(env) {
    return {
        repo: env.REPO || DEFAULT_REPO,
        branch: env.BRANCH || DEFAULT_BRANCH,
        path: env.PATH || DEFAULT_PATH
    };
}

async function readAccountFile(env) {
    const { repo, branch, path } = repoConfig(env);

    if (env.GITHUB_TOKEN) {
        const url = `https://api.github.com/repos/${repo}/contents/${encodeURIComponent(path)}?ref=${encodeURIComponent(branch)}`;
        const response = await fetch(url, { headers: githubHeaders(env) });

        if (!response.ok) {
            throw new HttpError(502, "upstream_error", `读取账户数据失败（GitHub ${response.status}）`);
        }

        const file = await response.json();
        return { accounts: JSON.parse(decodeBase64Text(file.content)), sha: file.sha };
    }

    const rawUrl = `https://raw.githubusercontent.com/${repo}/${branch}/${path}`;
    const response = await fetch(rawUrl, { headers: { "user-agent": "vtx-api" } });

    if (!response.ok) {
        throw new HttpError(502, "upstream_error", `读取账户数据失败（HTTP ${response.status}）`);
    }

    return { accounts: await response.json(), sha: null };
}

async function writeAccountFile(env, accounts, sha, message) {
    if (!env.GITHUB_TOKEN) {
        throw new HttpError(503, "write_unavailable", "服务端未配置 ACCOUNTS_KV 或 GITHUB_TOKEN，无法写入");
    }

    const { repo, branch, path } = repoConfig(env);
    const url = `https://api.github.com/repos/${repo}/contents/${encodeURIComponent(path)}`;
    const text = `${JSON.stringify(accounts, null, 4)}\n`;

    const response = await fetch(url, {
        method: "PUT",
        headers: { ...githubHeaders(env), "content-type": "application/json" },
        body: JSON.stringify({
            message,
            content: encodeBase64Text(text),
            sha,
            branch
        })
    });

    if (!response.ok) {
        const conflict = response.status === 409 || response.status === 422;
        throw new HttpError(
            conflict ? 409 : 502,
            conflict ? "conflict" : "upstream_error",
            `写入失败（GitHub ${response.status}）`
        );
    }
}

/**
 * 8.0：账户数据默认存进 Workers KV。
 *   - 有 ACCOUNTS_KV：KV 为准，读写都在 KV 完成（首次读会自动从仓库导入）
 *   - 没有 ACCOUNTS_KV：退回 7.0 的 GitHub account.json 读写方式
 */
function hasKv(env) {
    return Boolean(env.ACCOUNTS_KV && typeof env.ACCOUNTS_KV.get === "function");
}

function canWrite(env) {
    return hasKv(env) || Boolean(env.GITHUB_TOKEN);
}

const memoryStore = new Map();

function readMemory(env) {
    const entry = memoryStore.get(env);
    if (!entry || Date.now() - entry.at > MEMORY_TTL_MS) {
        return null;
    }
    return entry.accounts;
}

function writeMemory(env, accounts) {
    memoryStore.set(env, { at: Date.now(), accounts });
}

async function deleteAccountFileFromRepo(env, sha) {
    if (!env.GITHUB_TOKEN || !sha) {
        return false;
    }

    const { repo, branch, path } = repoConfig(env);
    const url = `https://api.github.com/repos/${repo}/contents/${encodeURIComponent(path)}`;

    const response = await fetch(url, {
        method: "DELETE",
        headers: { ...githubHeaders(env), "content-type": "application/json" },
        body: JSON.stringify({
            message: "安全更新：账户数据迁移至 Workers KV",
            sha,
            branch
        })
    });

    return response.ok;
}

async function migrateFromGithub(env) {
    const { accounts, sha } = await readAccountFile(env);
    await env.ACCOUNTS_KV.put(STORE_KEY, JSON.stringify(accounts));
    writeMemory(env, accounts);

    if (env.MIGRATE_DELETE_REPO_FILE === "false") {
        return accounts;
    }

    try {
        const removed = await deleteAccountFileFromRepo(env, sha);
        if (removed) {
            await env.ACCOUNTS_KV.put(MIGRATED_KEY, shanghaiTimestamp());
        }
    } catch (error) {
        /* 删除失败不影响读取，下次读取还会再试 */
    }

    return accounts;
}

async function readKvAccounts(env) {
    const stored = await env.ACCOUNTS_KV.get(STORE_KEY, "json");

    if (stored && typeof stored === "object" && !Array.isArray(stored)) {
        writeMemory(env, stored);
        return stored;
    }

    return await migrateFromGithub(env);
}

async function mirrorToGithub(env, accounts) {
    if (env.MIRROR_TO_GITHUB !== "true" || !env.GITHUB_TOKEN) {
        return;
    }

    try {
        const { sha } = await readAccountFile(env);
        await writeAccountFile(env, accounts, sha, "镜像：Workers KV → account.json");
    } catch (error) {
        /* 镜像失败不影响 KV 写入 */
    }
}

function cacheKey() {
    return new Request("https://vtx-api.internal/account.json", { method: "GET" });
}

function hasCache() {
    return typeof caches !== "undefined" && Boolean(caches.default);
}

async function loadAccounts(env) {
    if (hasKv(env)) {
        const remembered = readMemory(env);
        if (remembered) {
            return remembered;
        }
        return await readKvAccounts(env);
    }

    const ttl = Number(env.CACHE_TTL_SECONDS || DEFAULT_CACHE_TTL);

    if (hasCache() && ttl > 0) {
        const cached = await caches.default.match(cacheKey());
        if (cached) {
            return cached.json();
        }
    }

    const { accounts } = await readAccountFile(env);

    if (hasCache() && ttl > 0) {
        await caches.default.put(cacheKey(), new Response(JSON.stringify(accounts), {
            headers: {
                "content-type": "application/json; charset=utf-8",
                "cache-control": `max-age=${ttl}`
            }
        }));
    }

    return accounts;
}

async function invalidateCache(env) {
    memoryStore.delete(env);

    if (hasCache()) {
        try {
            await caches.default.delete(cacheKey());
        } catch (error) {
            /* 忽略 */
        }
    }
}

let storeChain = Promise.resolve();

function withStoreLock(task) {
    const run = storeChain.then(task, task);
    storeChain = run.then(() => undefined, () => undefined);
    return run;
}

/* ───────── 1.2.0：跨 isolate 的账户写锁（Durable Object 租约） ───────── */

const ACCOUNTS_LOCK_LEASE_MS = 30 * 1000;
const ACCOUNTS_LOCK_WAIT_MS = 8000;

function accountsLockStub(env) {
    if (!env.ACCOUNTS_LOCK || typeof env.ACCOUNTS_LOCK.idFromName !== "function") {
        return null;
    }
    try {
        return env.ACCOUNTS_LOCK.get(env.ACCOUNTS_LOCK.idFromName("accounts-write-lock"));
    } catch (error) {
        return null;
    }
}

/* 拿不到锁就等一会儿重试；绑定缺失时退化成只靠 isolate 内的锁 */
async function acquireAccountsLock(env) {
    const stub = accountsLockStub(env);
    if (!stub) {
        return async () => {};
    }

    const deadline = Date.now() + ACCOUNTS_LOCK_WAIT_MS;

    while (Date.now() < deadline) {
        let granted = false;
        try {
            const response = await stub.fetch("https://accounts-lock.internal/lock");
            const data = await response.json();
            granted = Boolean(data && data.granted);
        } catch (error) {
            return async () => {};
        }

        if (granted) {
            let released = false;
            return async () => {
                if (released) {
                    return;
                }
                released = true;
                try {
                    await stub.fetch("https://accounts-lock.internal/unlock");
                } catch (error) {
                    /* 拿不到也只会等到租约过期 */
                }
            };
        }

        await new Promise((resolve) => setTimeout(resolve, 30));
    }

    throw new HttpError(503, "busy", "账户正在被其他请求修改，请稍后重试");
}

async function commitAccounts(env, mutate) {
    if (!canWrite(env)) {
        throw new HttpError(503, "write_unavailable", "服务端未配置 ACCOUNTS_KV 或 GITHUB_TOKEN，无法写入");
    }

    if (hasKv(env)) {
        return await withStoreLock(async () => {
            // 1.2.0：isolate 内的 promise 链挡不住跨 isolate 的并发，再向 Durable Object 申请一把写锁
            const release = await acquireAccountsLock(env);
            try {
                const accounts = await readKvAccounts(env);
                await mutate(accounts);
                await env.ACCOUNTS_KV.put(STORE_KEY, JSON.stringify(accounts));
                writeMemory(env, accounts);
                await mirrorToGithub(env, accounts);
                return accounts;
            } finally {
                await release();
            }
        });
    }

    let lastError;

    for (let attempt = 0; attempt < 3; attempt += 1) {
        const { accounts, sha } = await readAccountFile(env);
        const message = await mutate(accounts);

        try {
            await writeAccountFile(env, accounts, sha, message);
            await invalidateCache(env);
            return accounts;
        } catch (error) {
            if (error.code !== "conflict") {
                throw error;
            }
            lastError = error;
        }
    }

    throw lastError || new HttpError(409, "conflict", "写入冲突，请重试");
}

function clientIp(request) {
    return request.headers.get("cf-connecting-ip") || "unknown";
}

function normalizeGeo(raw) {
    const source = plainObject(raw);
    const entry = {};

    const latitude = Number(source.latitude);
    const longitude = Number(source.longitude);

    if (Number.isFinite(latitude) && Number.isFinite(longitude)
        && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180) {
        entry.latitude = Number(latitude.toFixed(4));
        entry.longitude = Number(longitude.toFixed(4));
    }

    for (const [key, limit] of [["city", 40], ["region", 40], ["country", 40], ["isp", 60]]) {
        const text = String(source[key] == null ? "" : source[key]).replace(/\s+/g, " ").trim();
        if (text) {
            entry[key] = text.slice(0, limit);
        }
    }

    return entry;
}

function serverGeo(request) {
    const cf = request.cf;

    if (!cf) {
        return {};
    }

    const entry = {};
    const latitude = Number(cf.latitude);
    const longitude = Number(cf.longitude);

    if (Number.isFinite(latitude) && Number.isFinite(longitude)
        && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180) {
        entry.latitude = Number(latitude.toFixed(4));
        entry.longitude = Number(longitude.toFixed(4));
    }

    for (const [key, value] of [["city", cf.city], ["region", cf.region], ["country", cf.country], ["isp", cf.asOrganization]]) {
        const text = String(value == null ? "" : value).replace(/\s+/g, " ").trim();
        if (text) {
            entry[key] = text.slice(0, key === "isp" ? 60 : 40);
        }
    }

    return entry;
}

function loginLocationEntry(request, clientGeo) {
    const server = serverGeo(request);
    const client = normalizeGeo(clientGeo);
    const entry = {
        time: shanghaiTimestamp(),
        ip: clientIp(request),
        source: Object.keys(client).length ? "browser" : "worker"
    };

    const latitude = client.latitude === undefined ? server.latitude : client.latitude;
    const longitude = client.longitude === undefined ? server.longitude : client.longitude;

    if (latitude !== undefined && longitude !== undefined) {
        entry.latitude = latitude;
        entry.longitude = longitude;
    }

    for (const key of ["city", "region", "country", "isp"]) {
        const value = client[key] || server[key];
        if (value) {
            entry[key] = value;
        }
    }

    return entry;
}

async function recordLoginLocation(env, login, request, clientGeo) {
    const entry = loginLocationEntry(request, clientGeo);

    const accounts = await commitAccounts(env, (data) => {
        const account = data[login];

        if (!account) {
            throw new HttpError(404, "not_found", "账户不存在");
        }

        const history = Array.isArray(account.loginHistory) ? account.loginHistory : [];
        history.push(entry);
        account.loginHistory = history.slice(-LOGIN_HISTORY_LIMIT);

        return `登录记录：${login}${entry.ip ? ` ${entry.ip}` : ""}`;
    });

    return { entry, accounts };
}

function throttled(store, ip, windowMs, max) {
    const now = Date.now();
    const entry = store.get(ip);

    if (!entry || now - entry.start > windowMs) {
        store.set(ip, { start: now, count: 1 });
        return false;
    }

    entry.count += 1;
    return entry.count > max;
}

function toCents(value) {
    if (typeof value === "number") {
        return Number.isFinite(value) ? Math.round(value * 100) : null;
    }

    const text = String(value ?? "").trim().replace(/,/g, "");
    if (!/^\d+(\.\d{1,2})?$/.test(text)) {
        return null;
    }
    return Math.round(Number(text) * 100);
}

function fromCents(cents) {
    return (cents / 100).toFixed(2);
}

/* 15.1.0：余额可能超过 Number.MAX_SAFE_INTEGER（例如 1,000,000,009,043,627,695.00），
   toCents 用 Number 会把 +5.00 直接吃掉。这里用 BigInt 精确地按「分」做加减，
   只把最终结果写回两位小数字符串；普通余额的行为完全不变。 */
/* 15.1.0：历史账户里可能把余额存成了 Number 的科学计数法（例如 1e+40）。
   先把 1e+40 / 1.5e-2 展开成普通十进制，再用 BigInt 按「分」计算，避免写成 0。 */
function moneyPlainText(value) {
    let text = String(value == null ? "" : value).trim().replace(/,/g, "");
    if (!text) return "";
    let sign = "";
    if (text[0] === "+" || text[0] === "-") {
        sign = text[0] === "-" ? "-" : "";
        text = text.slice(1);
    }
    const scientific = /^(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(text);
    if (scientific) {
        const whole = scientific[1];
        const fraction = scientific[2] || "";
        const power = Number(scientific[3]);
        const digits = whole + fraction;
        const point = whole.length + power;
        if (point <= 0) {
            text = "0." + "0".repeat(-point) + digits;
        } else if (point >= digits.length) {
            text = digits + "0".repeat(point - digits.length);
        } else {
            text = digits.slice(0, point) + "." + digits.slice(point);
        }
        text = text.replace(/^0+(?=\d)/, "").replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
    }
    return sign + text;
}

function moneyCentsExact(value) {
    const text = moneyPlainText(value);
    const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(text);
    if (!match) return null;
    return BigInt(match[1]) * 100n + BigInt((match[2] || "").padEnd(2, "0"));
}

function centsExactText(cents) {
    const negative = cents < 0n;
    const abs = negative ? -cents : cents;
    const text = `${abs / 100n}.${String(abs % 100n).padStart(2, "0")}`;
    return negative ? `-${text}` : text;
}

function addMoney(value, deltaCents) {
    const base = moneyCentsExact(value);
    if (base === null) return String(value == null ? "0.00" : value);
    let delta;
    try {
        delta = BigInt(deltaCents);
    } catch (error) {
        delta = 0n;
    }
    return centsExactText(base + delta);
}

/* ───────── 1.2.0：服务端商品目录 / 库存 ───────── */

function shopStockKey(id) {
    return `shop:stock:${id}`;
}

function shopOrigin(request, env) {
    const configured = String(env.PUBLIC_BASE || "").trim().replace(/\/+$/, "");
    if (configured) {
        return configured;
    }
    const origin = new URL(request.url).origin;
    return /\.workers\.dev$/i.test(new URL(origin).hostname) ? DEFAULT_SITE_ORIGIN : origin;
}

/* shop.json 的格式：{ version, items: [...], "分类名": [...] } */
function flattenShopCatalog(catalog) {
    const items = new Map();
    const source = plainObject(catalog);

    const push = (raw) => {
        const entry = plainObject(raw);
        const id = String(entry.id ?? "").trim();
        const name = String(entry.name ?? "").trim();
        const cents = toCents(entry.price);
        const freeApp = entry.type === "xosapp";
        if (!id || !name || cents === null || (cents <= 0 && !freeApp) || items.has(id)) {
            return;
        }
        const bundle = entry.bundle === true || entry.type === "bundle";
        const virtual = entry.virtual === true || entry.type === "xos" || freeApp || bundle;
        const bundleItems = Array.isArray(entry.bundleItems)
            ? entry.bundleItems.map((item) => String(item || "").trim()).filter(Boolean)
            : [];
        const stock = Number(entry.stock);
        items.set(id, {
            id,
            name,
            cents,
            stock: virtual
                ? 9999
                : (Number.isFinite(stock) ? Math.max(0, Math.floor(stock)) : 0),
            virtual,
            bundle,
            bundleItems,
            type: String(entry.type || "").trim(),
            xosEdition: String(entry.xosEdition || "").trim(),
            xosRank: Number(entry.xosRank) || 0,
            xosGeneration: Math.max(1, Number(entry.xosGeneration) || 1),
            xosVersion: String(entry.xosVersion || "").trim(),
            xosSnapshot: String(entry.xosSnapshot || "").trim(),
            xosLanguageSupport: Array.isArray(entry.xosLanguageSupport)
                ? entry.xosLanguageSupport.map((item) => String(item || "")).filter(Boolean)
                : ["zh-CN"],
            xosUpgradePrice: String(entry.xosUpgradePrice || "25.00"),
            xosUpgradeFrom: String(entry.xosUpgradeFrom || "").trim(),
            xosFpsWarning: Number(entry.xosFpsWarning) || 0,
            xosFpsWarningMax: Number(entry.xosFpsWarningMax) || 0,
            xosConfig: plainObject(entry.xosConfig),
            xosApps: Array.isArray(entry.xosApps) ? entry.xosApps.map((item) => String(item || "")).filter(Boolean) : [],
            refreshRates: Array.isArray(entry.refreshRates) ? entry.refreshRates.map((item) => Number(item) || 0).filter(Boolean) : [],
            xosFormFactor: entry.xosFormFactor === "phone" ? "phone" : "",
            xosPhonePro: entry.xosPhonePro === true,
            xosFileSharing: String(entry.xosFileSharing || "").trim(),
            appId: String(entry.appId || "").trim(),
            appScope: String(entry.appScope || "").trim(),
            appAction: String(entry.appAction || "").trim()
        });
    };

    for (const value of Object.values(source)) {
        if (Array.isArray(value)) {
            value.forEach(push);
        }
    }
    if (Array.isArray(source.items)) {
        source.items.forEach(push);
    }
    return items;
}

async function mergeMerchantProducts(env, items) {
    if (!hasKv(env)) return items;
    const merchantProducts = await readMerchantProductList(env);
    for (const product of merchantProducts) {
        if (product.status !== "approved" || items.has(product.id)) continue;
        const cents = toCents(product.price);
        if (cents === null || cents <= 0) continue;
        items.set(product.id, {
            id: product.id,
            name: product.name,
            cents,
            stock: Math.max(0, Math.floor(Number(product.stock) || 0)),
            virtual: false,
            merchant: true,
            ownerLogin: product.ownerLogin,
            shopName: product.shopName,
            category: product.category,
            image: product.image || "",
            description: product.description || "",
            xosEdition: "",
            xosRank: 0,
            xosGeneration: 1,
            xosUpgradePrice: "0.00",
            xosConfig: {},
            xosApps: [],
            refreshRates: [],
            type: "",
            xosFormFactor: "",
            xosPhonePro: false,
            xosFileSharing: "",
            appId: "",
            appScope: "",
            appAction: ""
        });
    }
    return items;
}

let shopCache = { at: 0, items: null };

async function loadShopCatalog(request, env) {
    // SHOP_CATALOG 可选：直接给 Worker 一份目录（测试或站点静态文件不可达时用）
    if (env.SHOP_CATALOG) {
        const inline = typeof env.SHOP_CATALOG === "string" ? JSON.parse(env.SHOP_CATALOG) : env.SHOP_CATALOG;
        return await mergeMerchantProducts(env, flattenShopCatalog(inline));
    }

    if (shopCache.items && Date.now() - shopCache.at < SHOP_CACHE_TTL_MS) {
        return shopCache.items;
    }

    const target = `${shopOrigin(request, env)}/shop.json`;
    const response = await fetch(target, {
        cf: { cacheTtl: 0, cacheEverything: false },
        headers: { accept: "application/json" }
    });

    if (!response.ok) {
        throw new HttpError(502, "catalog_unavailable", "读取商品目录失败，请稍后重试");
    }

    const items = await mergeMerchantProducts(env, flattenShopCatalog(await response.json()));
    shopCache = { at: Date.now(), items };
    return items;
}

function findShopItem(items, key) {
    const text = String(key || "").trim();
    if (!text) {
        return null;
    }
    if (items.has(text)) {
        return items.get(text);
    }
    for (const item of items.values()) {
        if (item.name === text) {
            return item;
        }
    }
    return null;
}

function shanghaiDate() {
    const now = new Date(Date.now() + 8 * 60 * 60 * 1000);
    return `${now.getUTCFullYear()}/${now.getUTCMonth() + 1}/${now.getUTCDate()}`;
}

function shanghaiTimestamp(ms = Date.now()) {
    const now = new Date(ms + 8 * 60 * 60 * 1000);
    const pad = (value) => String(value).padStart(2, "0");
    return `${now.getUTCFullYear()}/${pad(now.getUTCMonth() + 1)}/${pad(now.getUTCDate())} `
        + `${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}:${pad(now.getUTCSeconds())}`;
}

function randomCode(bytes = 16) {
    const buffer = new Uint8Array(bytes);
    crypto.getRandomValues(buffer);
    return encodeBase64Url(buffer);
}

/* 短 API Key 为 xai- + 32 位 hex（16 字节 CSPRNG，总长 36） */
function randomHex(bytes = 16) {
    const buffer = new Uint8Array(bytes);
    crypto.getRandomValues(buffer);
    return Array.from(buffer, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/* 1.2.0：邀请码改用 CSPRNG，Math.random 可预测 */
function randomDigits(digits) {
    const min = digits === 4 ? 0 : 10000000;
    const span = digits === 4 ? 10000 : 90000000;
    const limit = Math.floor(4294967296 / span) * span;
    const buffer = new Uint32Array(1);
    let value = 0;
    do {
        crypto.getRandomValues(buffer);
        value = buffer[0];
    } while (value >= limit);
    return String(min + (value % span)).padStart(digits, "0");
}

function siteOrigin(request, env) {
    const configured = String(env.PUBLIC_BASE || "").trim().replace(/\/+$/, "");
    return configured || new URL(request.url).origin;
}

function receiptCodeUrl(request, env, code) {
    return `${siteOrigin(request, env)}/API_VTXPAY.html?rc=${encodeURIComponent(code)}`;
}

function receiptView(request, env, login, account) {
    const receipt = plainObject(account.receipt);
    if (!receipt.id) {
        return { code: null, amount: null, createdAt: null, url: null };
    }
    return {
        code: String(receipt.id),
        amount: receipt.amount === null || receipt.amount === undefined ? null : String(receipt.amount),
        createdAt: receipt.createdAt || null,
        url: receiptCodeUrl(request, env, String(receipt.id))
    };
}

function findReceiptOwner(accounts, code) {
    for (const [login, account] of Object.entries(accounts)) {
        const receipt = plainObject(account && account.receipt);
        if (receipt.id && String(receipt.id) === code) {
            return { login, account };
        }
    }
    return null;
}

async function handleCreateReceiptCode(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }

    if (!canWrite(env)) {
        return jsonResponse({ error: "write_unavailable", message: "服务端未配置 ACCOUNTS_KV 或 GITHUB_TOKEN，无法生成收款码" }, 503, cors);
    }

    if (throttled(writeAttempts, clientIp(request), WRITE_WINDOW_MS, WRITE_MAX_ATTEMPTS)) {
        return jsonResponse({ error: "too_many_requests", message: "操作过于频繁，请稍后再试" }, 429, cors);
    }

    const login = session.payload.sub;
    const raw = await readJsonBody(request);
    const body = plainObject(raw);
    const hasAmount = body.amount !== undefined && body.amount !== null && String(body.amount).trim() !== "";

    let amountCents = null;

    if (hasAmount) {
        amountCents = toCents(body.amount);
        if (amountCents === null || amountCents <= 0) {
            return jsonResponse({ error: "bad_request", message: "amount 必须是大于 0 的数字，最多两位小数" }, 400, cors);
        }
        if (amountCents > MAX_TRADE_CENTS) {
            return jsonResponse({ error: "bad_request", message: `单笔金额不能超过 ${fromCents(MAX_TRADE_CENTS)} VTX` }, 400, cors);
        }
    }

    let created = null;

    const accounts = await commitAccounts(env, (data) => {
        const account = data[login];

        if (!account) {
            throw new HttpError(404, "not_found", "账户不存在");
        }

        account.receipt = {
            id: randomCode(),
            amount: amountCents === null ? null : fromCents(amountCents),
            createdAt: shanghaiTimestamp()
        };
        created = account.receipt;

        return `生成收款码：${login}`;
    });

    const view = receiptView(request, env, login, accounts[login]);

    return jsonResponse({
        ok: true,
        login,
        payeeName: publicAccount(accounts[login]).username,
        ...view,
        url: view.url || receiptCodeUrl(request, env, created.id)
    }, 200, cors);
}

async function handleGetReceiptCode(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }

    const login = session.payload.sub;
    const accounts = await loadAccounts(env);
    const account = accounts[login];

    if (!account) {
        return jsonResponse({ error: "not_found", message: "账户不存在" }, 404, cors);
    }

    return jsonResponse({
        ok: true,
        login,
        payeeName: publicAccount(account).username,
        ...receiptView(request, env, login, account)
    }, 200, cors);
}

async function handleDeleteReceiptCode(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }

    if (!canWrite(env)) {
        return jsonResponse({ error: "write_unavailable", message: "服务端未配置 ACCOUNTS_KV 或 GITHUB_TOKEN，无法撤销收款码" }, 503, cors);
    }

    const login = session.payload.sub;

    const accounts = await commitAccounts(env, (data) => {
        const account = data[login];

        if (!account) {
            throw new HttpError(404, "not_found", "账户不存在");
        }

        const receipt = plainObject(account.receipt);
        if (!receipt.id) {
            throw new HttpError(404, "not_found", "当前没有有效的收款码");
        }

        delete account.receipt;
        return `撤销收款码：${login}`;
    });

    return jsonResponse({
        ok: true,
        login,
        removed: login,
        code: null,
        amount: null,
        createdAt: null,
        url: null,
        payeeName: publicAccount(accounts[login]).username
    }, 200, cors);
}

async function handleResolveReceiptCode(request, env, cors, code) {
    // 收款码要求「刷新/撤销后立即失效」，所以这里跳过内存缓存，直接读最新数据
    const accounts = hasKv(env)
        ? await readKvAccounts(env)
        : (await readAccountFile(env)).accounts;
    const found = findReceiptOwner(accounts, code);

    if (!found) {
        return jsonResponse({ error: "not_found", message: "收款码不存在或已失效" }, 404, cors);
    }

    const view = receiptView(request, env, found.login, found.account);

    return jsonResponse({
        ok: true,
        code: view.code,
        payee: found.login,
        payeeName: publicAccount(found.account).username,
        amount: view.amount,
        createdAt: view.createdAt,
        url: view.url
    }, 200, cors);
}

async function handlePayReceiptCode(request, env, cors, code) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }

    if (!canWrite(env)) {
        return jsonResponse({ error: "write_unavailable", message: "服务端未配置 ACCOUNTS_KV 或 GITHUB_TOKEN，无法付款" }, 503, cors);
    }

    if (throttled(tradeAttempts, clientIp(request), TRADE_WINDOW_MS, TRADE_MAX_ATTEMPTS)) {
        return jsonResponse({ error: "too_many_requests", message: "记账过于频繁，请稍后再试" }, 429, cors);
    }

    const payer = session.payload.sub;
    const raw = await readJsonBody(request);
    const body = plainObject(raw);

    const password = String(body.password ?? "");
    if (!password) {
        return jsonResponse({ error: "bad_request", message: "缺少 password：付款需要密码确认" }, 400, cors);
    }

    const description = String(body.description ?? "").trim();
    if (description.length > MAX_DESCRIPTION_LENGTH) {
        return jsonResponse({ error: "bad_request", message: `description 最长 ${MAX_DESCRIPTION_LENGTH} 个字符` }, 400, cors);
    }

    let payerTrade = null;
    let payeeInfo = null;

    const accounts = await commitAccounts(env, async (data) => {
        const found = findReceiptOwner(data, code);

        if (!found) {
            throw new HttpError(404, "not_found", "收款码不存在或已失效");
        }

        const payeeAccount = found.account;

        if (found.login === payer) {
            throw new HttpError(400, "bad_request", "不能扫自己的收款码付款");
        }

        const payerAccount = data[payer];
        if (!payerAccount) {
            throw new HttpError(404, "not_found", "付款账户不存在");
        }

        if (!(await verifyPasswordValue(payerAccount.password, password))) {
            throw new HttpError(400, "invalid_password", "密码不正确，付款已取消");
        }

        const receipt = plainObject(payeeAccount.receipt);
        let amountCents = receipt.amount === null || receipt.amount === undefined ? null : toCents(receipt.amount);

        if (amountCents === null) {
            amountCents = toCents(body.amount);
            if (amountCents === null || amountCents <= 0) {
                throw new HttpError(400, "bad_request", "该收款码没有预设金额，请填写 amount");
            }
        }

        if (amountCents > MAX_TRADE_CENTS) {
            throw new HttpError(400, "bad_request", `单笔金额不能超过 ${fromCents(MAX_TRADE_CENTS)} VTX`);
        }

        const payerBalance = toCents(payerAccount.money) ?? 0;
        if (payerBalance < amountCents) {
            throw new HttpError(400, "insufficient_funds", `余额不足，当前余额 ${fromCents(payerBalance)} VTX`);
        }

        const payeeBalance = toCents(payeeAccount.money) ?? 0;
        const payerName = String(payerAccount.username || payer);
        const payeeName = String(payeeAccount.username || found.login);
        const price = fromCents(amountCents);
        const time = shanghaiTimestamp();

        payerTrade = {
            name: "付款",
            description,
            time,
            from: payerName,
            to: payeeName,
            price: `-${price}`
        };
        const payeeTrade = {
            name: "收款",
            description,
            time,
            from: payerName,
            to: payeeName,
            price: `+${price}`
        };

        payerAccount.trades = Array.isArray(payerAccount.trades) ? payerAccount.trades : [];
        payerAccount.trades.push(payerTrade);
        payerAccount.money = addMoney(payerAccount.money, -amountCents);

        payeeAccount.trades = Array.isArray(payeeAccount.trades) ? payeeAccount.trades : [];
        payeeAccount.trades.push(payeeTrade);
        payeeAccount.money = addMoney(payeeAccount.money, amountCents);

        payeeInfo = { login: found.login, username: payeeName };

        return `收款码付款：${payerName} → ${payeeName} ${price} VTX`;
    });

    return jsonResponse({
        ok: true,
        login: payer,
        trade: payerTrade,
        payee: payeeInfo,
        account: publicAccount(accounts[payer]),
        payeeAccount: {
            login: payeeInfo ? payeeInfo.login : "",
            money: payeeInfo ? publicAccount(accounts[payeeInfo.login]).money : ""
        }
    }, 200, cors);
}

async function handleLogin(request, env, cors) {
    const ip = clientIp(request);

    if (throttled(loginAttempts, ip, LOGIN_WINDOW_MS, LOGIN_MAX_ATTEMPTS)) {
        return jsonResponse({ error: "too_many_requests", message: "尝试过于频繁，请稍后再试" }, 429, cors);
    }

    let body;
    try {
        body = await request.json();
    } catch (error) {
        return jsonResponse({ error: "bad_request", message: "请求体必须是 JSON" }, 400, cors);
    }

    const login = String(body && body.login || "").trim();
    const password = String(body && body.password || "");

    if (!login || !password) {
        return jsonResponse({ error: "bad_request", message: "缺少 login 或 password" }, 400, cors);
    }

    const accounts = await loadAccounts(env);
    const account = accounts[login];

    if (!account || !(await verifyPasswordValue(account.password, password))) {
        return jsonResponse({ error: "invalid_credentials", message: "登录名或密码不正确" }, 401, cors);
    }

    if (!env.SIGNING_SECRET) {
        return jsonResponse({ error: "server_misconfigured", message: "服务端未配置 SIGNING_SECRET" }, 500, cors);
    }

    // 1.2.0：旧账户的明文密码在首次登录成功后就地升级为 PBKDF2 哈希
    // 1.4.0：顺带给还没有可显示副本的账户补一份 passwordSealed
    const needsSeal = Boolean(env.PASSWORD_VIEW_KEY) && !account.passwordSealed;
    if (!isPasswordHashed(account.password) || needsSeal) {
        await upgradePasswordHash(env, login, password);
    }

    const now = Math.floor(Date.now() / 1000);
    const ttl = Number(env.TOKEN_TTL_SECONDS || DEFAULT_TTL);
    const token = await signToken({ sub: login, iat: now, exp: now + ttl, iss: "vtx-api" }, env.SIGNING_SECRET);

    const recorded = await recordLoginLocationSafely(env, login, request, body && body.geo);
    const current = recorded.accounts && recorded.accounts[login] ? recorded.accounts[login] : account;

    return jsonResponse({
        token,
        expiresAt: new Date((now + ttl) * 1000).toISOString(),
        login,
        account: selfAccount(current),
        loginLocation: recorded.entry
    }, 200, cors);
}

async function recordLoginLocationSafely(env, login, request, clientGeo) {
    try {
        return await recordLoginLocation(env, login, request, clientGeo);
    } catch (error) {
        /* 登录记录失败不能影响登录本身 */
        return { entry: null };
    }
}

async function sha256Hex(text) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text || "")));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function xaiKeyHash(key) {
    return await sha256Hex(String(key || ""));
}

async function requireSession(request, env, cors) {
    const header = request.headers.get("Authorization") || "";
    const rawToken = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
    const isShortKey = rawToken.startsWith("xai-");
    const isXaiKey = rawToken.startsWith("xai_");
    const token = isXaiKey ? rawToken.slice(4) : rawToken;

    if (!rawToken) {
        return { error: jsonResponse({ error: "unauthorized", message: "缺少 Authorization: Bearer <token>" }, 401, cors) };
    }

    /* 短 Key（xai- + 32 hex）：不当作 JWT，直接 SHA-256 后在所有账户的
       xaiKeys 里扫描（未撤销且未过期）。命中后合成 xai_key payload。 */
    if (isShortKey) {
        const hash = await xaiKeyHash(rawToken);
        const accounts = await loadAccounts(env);
        const now = Math.floor(Date.now() / 1000);
        let owner = "";
        let found = null;
        for (const [login, account] of Object.entries(accounts || {})) {
            const keys = account && Array.isArray(account.xaiKeys) ? account.xaiKeys : [];
            for (const item of keys) {
                if (item && item.hash === hash && !item.revoked) {
                    found = item;
                    owner = login;
                    break;
                }
            }
            if (found) {
                break;
            }
        }
        if (!found) {
            return { error: jsonResponse({ error: "unauthorized", message: "API Key 无效或已撤销" }, 401, cors) };
        }
        const expiresAt = Number(found.expiresAt) || 0;
        if (!expiresAt || expiresAt <= now) {
            return { error: jsonResponse({ error: "unauthorized", message: "API Key 已过期" }, 401, cors) };
        }
        return { payload: { sub: owner, kind: "xai_key", iat: now, exp: expiresAt, apiKeyId: found.id } };
    }

    if (!token) {
        return { error: jsonResponse({ error: "unauthorized", message: "缺少 Authorization: Bearer <token>" }, 401, cors) };
    }

    const payload = await verifyToken(token, env.SIGNING_SECRET);
    if (!payload) {
        return { error: jsonResponse({ error: "unauthorized", message: "token 无效或已过期" }, 401, cors) };
    }
    if (isXaiKey || payload.kind === "xai_key") {
        const fullKey = rawToken.startsWith("xai_") ? rawToken : `xai_${rawToken}`;
        const hash = await xaiKeyHash(fullKey);
        const accounts = await loadAccounts(env);
        const account = accounts[payload.sub];
        const found = account && Array.isArray(account.xaiKeys)
            ? account.xaiKeys.find((item) => item && item.hash === hash && !item.revoked)
            : null;
        if (!found) {
            return { error: jsonResponse({ error: "unauthorized", message: "API Key 无效或已撤销" }, 401, cors) };
        }
        payload.apiKeyId = found.id;
    }

    return { payload };
}

/* 3.1.0：分享接口的可选登录。文件播放 / 封面预览允许把 token 放在 ?token= 里，
   跟聊天室媒体一样，方便 <audio> / <img> 这类不能自定义请求头的标签。 */
async function optionalLogin(request, env) {
    const header = request.headers.get("Authorization") || "";
    let token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
    if (!token) {
        try {
            token = new URL(request.url).searchParams.get("token") || "";
        } catch (error) {
            token = "";
        }
    }
    if (!token) {
        return "";
    }
    try {
        const payload = await verifyToken(token, env.SIGNING_SECRET);
        return payload && payload.sub ? payload.sub : "";
    } catch (error) {
        return "";
    }
}

async function handleAccounts(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }

    const accounts = await loadAccounts(env);
    const output = {};

    for (const [login, account] of Object.entries(accounts)) {
        output[login] = publicAccount(account);
    }

    return jsonResponse({ me: session.payload.sub, count: Object.keys(output).length, accounts: output }, 200, cors);
}

async function handleAccount(request, env, cors, login) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }

    const accounts = await loadAccounts(env);
    const account = accounts[login];

    if (!account) {
        return jsonResponse({ error: "not_found", message: "账户不存在" }, 404, cors);
    }

    return jsonResponse({ login, account: publicAccount(account) }, 200, cors);
}

function xaiKeyView(record) {
    return {
        id: record.id || "",
        name: record.name || "",
        prefix: record.prefix || "",
        createdAt: Number(record.createdAt) || 0,
        lastUsedAt: Number(record.lastUsedAt) || 0,
        revoked: Boolean(record.revoked),
        expiresAt: Number(record.expiresAt) || 0,
        format: record.format || "jwt"
    };
}

async function handleApiKeys(request, env, cors, rawId) {
    const session = await requireSession(request, env, cors);
    if (session.error) return session.error;
    const login = session.payload.sub;

    if (request.method === "GET" && !rawId) {
        const accounts = await loadAccounts(env);
        const account = accounts[login] || {};
        const keys = (Array.isArray(account.xaiKeys) ? account.xaiKeys : []).filter((item) => item && !item.revoked).map(xaiKeyView);
        return jsonResponse({ ok: true, keys }, 200, cors);
    }

    if (!canWrite(env)) {
        return jsonResponse({ error: "write_unavailable", message: "服务端未配置写入存储" }, 503, cors);
    }

    if (request.method === "POST" && !rawId) {
        const body = plainObject(await readJsonBody(request));
        const name = String(body.name || "XAI API Key").trim().slice(0, 40) || "XAI API Key";
        const days = Math.max(1, Math.min(365, Number(body.days) || 90));
        // 默认创建短 Key；显式传 format:"jwt"/"legacy"/"long"/"xai_" 或 legacy:true 时仍可创建旧 xai_ JWT Key。
        const legacy = body.format === "jwt" || body.format === "legacy" || body.format === "long" || body.format === "xai_" || body.legacy === true;
        let created = null;
        await commitAccounts(env, async (data) => {
            const account = data[login];
            if (!account) throw new HttpError(404, "not_found", "账户不存在");
            if (body.password) await checkPassword(account, String(body.password));
            const now = Math.floor(Date.now() / 1000);
            const expiresAt = now + days * 86400;
            let key;
            let record;
            if (legacy) {
                const jti = randomCode(8);
                const token = await signToken({ sub: login, kind: "xai_key", iat: now, exp: expiresAt, jti }, env.SIGNING_SECRET);
                key = `xai_${token}`;
                record = {
                    id: `xak_${randomCode(9)}`,
                    name,
                    prefix: key.slice(0, 18),
                    hash: await xaiKeyHash(key),
                    createdAt: Date.now(),
                    expiresAt,
                    format: "jwt",
                    lastUsedAt: 0,
                    revoked: false
                };
            } else {
                key = `xai-${randomHex(16)}`;
                record = {
                    id: `xak_${randomCode(9)}`,
                    name,
                    prefix: key.slice(0, 12),
                    hash: await xaiKeyHash(key),
                    createdAt: Date.now(),
                    expiresAt,
                    format: "short",
                    lastUsedAt: 0,
                    revoked: false
                };
            }
            account.xaiKeys = Array.isArray(account.xaiKeys) ? account.xaiKeys : [];
            account.xaiKeys = account.xaiKeys.filter((item) => item && !item.revoked).slice(-29);
            account.xaiKeys.push(record);
            created = { key, apiKey: xaiKeyView(record) };
            return `创建 XAI API Key：${name}`;
        });
        return jsonResponse({ ok: true, key: created.key, apiKey: created.apiKey }, 201, cors);
    }

    if (request.method === "DELETE" && rawId) {
        const id = String(rawId || "").trim();
        await commitAccounts(env, async (data) => {
            const account = data[login];
            if (!account) throw new HttpError(404, "not_found", "账户不存在");
            const keys = Array.isArray(account.xaiKeys) ? account.xaiKeys : [];
            const index = keys.findIndex((item) => item && item.id === id);
            if (index < 0) throw new HttpError(404, "not_found", "API Key 不存在");
            const [found] = keys.splice(index, 1);
            account.xaiKeys = keys;
            return `删除 XAI API Key：${(found && found.name) || id}`;
        });
        return jsonResponse({ ok: true, deleted: id }, 200, cors);
    }

    return jsonResponse({ error: "bad_request", message: "不支持的 API Key 操作" }, 400, cors);
}
async function handleMe(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }

    const accounts = await ensureAccountUids(env, [session.payload.sub]);
    const account = accounts[session.payload.sub];

    if (!account) {
        return jsonResponse({ error: "not_found", message: "账户不存在" }, 404, cors);
    }

    return jsonResponse({
        login: session.payload.sub,
        expiresAt: new Date(session.payload.exp * 1000).toISOString(),
        account: selfAccount(account)
    }, 200, cors);
}

async function readJsonBody(request) {
    try {
        return await request.json();
    } catch (error) {
        throw new HttpError(400, "bad_request", "请求体必须是 JSON");
    }
}

function plainObject(value) {
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

/* 有些接口（结束邀请、加入邀请等）允许不带请求体 */
async function readOptionalBody(request) {
    try {
        return plainObject(await readJsonBody(request));
    } catch (error) {
        return {};
    }
}

function validateGameName(game) {
    if (!GAME_PATTERN.test(game)) {
        throw new HttpError(400, "bad_request", "游戏名称不合法（1-32 个字符，可用中英文、数字、空格、_ . -）");
    }
    return game;
}

async function handleSetData(request, env, cors, login, game) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }

    if (session.payload.sub !== login) {
        return jsonResponse({ error: "forbidden", message: "只能修改自己的账户数据" }, 403, cors);
    }

    if (!canWrite(env)) {
        return jsonResponse({ error: "write_unavailable", message: "服务端未配置 ACCOUNTS_KV 或 GITHUB_TOKEN，无法写入" }, 503, cors);
    }

    if (throttled(writeAttempts, clientIp(request), WRITE_WINDOW_MS, WRITE_MAX_ATTEMPTS)) {
        return jsonResponse({ error: "too_many_requests", message: "写入过于频繁，请稍后再试" }, 429, cors);
    }

    try {
        validateGameName(game);
    } catch (error) {
        return jsonResponse({ error: error.code, message: error.message }, error.status, cors);
    }

    const patch = await readJsonBody(request);

    if (!plainObject(patch) || Array.isArray(patch)) {
        return jsonResponse({ error: "bad_request", message: "请求体必须是该游戏的 JSON 对象" }, 400, cors);
    }

    const keys = Object.keys(patch);

    if (keys.length === 0) {
        return jsonResponse({ error: "bad_request", message: "至少需要提供一个键" }, 400, cors);
    }
    if (keys.length > MAX_KEYS_PER_WRITE) {
        return jsonResponse({ error: "bad_request", message: `一次最多写入 ${MAX_KEYS_PER_WRITE} 个键` }, 400, cors);
    }

    for (const key of keys) {
        if (!KEY_PATTERN.test(key)) {
            return jsonResponse({ error: "bad_request", message: `键名不合法：${key}（仅允许字母、数字、_ . -，最长 64）` }, 400, cors);
        }
    }

    let gameData = null;

    const accounts = await commitAccounts(env, (data) => {
        const account = data[login];

        if (!account) {
            throw new HttpError(404, "not_found", "账户不存在");
        }

        account.data = plainObject(account.data);

        if (!(game in account.data) && Object.keys(account.data).length >= MAX_GAMES) {
            throw new HttpError(400, "bad_request", `每个账户最多保存 ${MAX_GAMES} 个游戏的数据`);
        }

        gameData = { ...plainObject(account.data[game]), ...patch };
        account.data[game] = gameData;

        const size = new TextEncoder().encode(JSON.stringify(account.data)).length;
        if (size > MAX_DATA_BYTES) {
            throw new HttpError(413, "payload_too_large", `数据总量超过 ${MAX_DATA_BYTES} 字节上限`);
        }

        return `更新账户数据：${login}（${game} → ${keys.join(", ")}）`;
    });

    return jsonResponse({
        ok: true,
        login,
        game,
        keys,
        gameData,
        data: publicAccount(accounts[login]).data
    }, 200, cors);
}

async function handleGetData(request, env, cors, login, game) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }

    if (session.payload.sub !== login) {
        return jsonResponse({ error: "forbidden", message: "只能读取自己的账户数据" }, 403, cors);
    }

    try {
        validateGameName(game);
    } catch (error) {
        return jsonResponse({ error: error.code, message: error.message }, error.status, cors);
    }

    const accounts = await loadAccounts(env);
    const account = accounts[login];

    if (!account) {
        return jsonResponse({ error: "not_found", message: "账户不存在" }, 404, cors);
    }

    return jsonResponse({
        ok: true,
        login,
        game,
        gameData: plainObject(plainObject(account.data)[game])
    }, 200, cors);
}

async function handleDeleteData(request, env, cors, login, game, key) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }

    if (session.payload.sub !== login) {
        return jsonResponse({ error: "forbidden", message: "只能修改自己的账户数据" }, 403, cors);
    }

    if (!canWrite(env)) {
        return jsonResponse({ error: "write_unavailable", message: "服务端未配置 ACCOUNTS_KV 或 GITHUB_TOKEN，无法写入" }, 503, cors);
    }

    if (throttled(writeAttempts, clientIp(request), WRITE_WINDOW_MS, WRITE_MAX_ATTEMPTS)) {
        return jsonResponse({ error: "too_many_requests", message: "写入过于频繁，请稍后再试" }, 429, cors);
    }

    try {
        validateGameName(game);
    } catch (error) {
        return jsonResponse({ error: error.code, message: error.message }, error.status, cors);
    }

    const accounts = await commitAccounts(env, (data) => {
        const account = data[login];

        if (!account) {
            throw new HttpError(404, "not_found", "账户不存在");
        }

        account.data = plainObject(account.data);

        if (!(game in account.data)) {
            throw new HttpError(404, "not_found", `没有这个游戏的数据：${game}`);
        }

        if (!key) {
            delete account.data[game];
            return `删除账户数据：${login}（${game} 全部）`;
        }

        const ns = plainObject(account.data[game]);

        if (!(key in ns)) {
            throw new HttpError(404, "not_found", `键不存在：${game}.${key}`);
        }

        delete ns[key];
        account.data[game] = ns;

        return `删除账户数据：${login}（${game}.${key}）`;
    });

    return jsonResponse({
        ok: true,
        login,
        game,
        removed: key || game,
        data: publicAccount(accounts[login]).data
    }, 200, cors);
}

async function handleRegister(request, env, cors) {
    const ip = clientIp(request);

    if (throttled(registerAttempts, ip, REGISTER_WINDOW_MS, REGISTER_MAX_ATTEMPTS)) {
        return jsonResponse({ error: "too_many_requests", message: "注册过于频繁，请稍后再试" }, 429, cors);
    }

    if (!canWrite(env)) {
        return jsonResponse({ error: "write_unavailable", message: "服务端未配置 ACCOUNTS_KV 或 GITHUB_TOKEN，无法创建账户" }, 503, cors);
    }

    if (!env.SIGNING_SECRET) {
        return jsonResponse({ error: "server_misconfigured", message: "服务端未配置 SIGNING_SECRET" }, 500, cors);
    }

    const body = await readJsonBody(request);

    if (!body || typeof body !== "object" || Array.isArray(body)) {
        return jsonResponse({ error: "bad_request", message: "请求体必须是一个 JSON 对象" }, 400, cors);
    }

    const login = String(body.login || "").trim();
    const password = String(body.password || "");
    const username = String(body.username || "").trim();

    if (!LOGIN_NAME_PATTERN.test(login)) {
        return jsonResponse({ error: "bad_request", message: "登录账户名需要 2-20 个字符，且不能包含空格" }, 400, cors);
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
        return jsonResponse({ error: "bad_request", message: `密码至少 ${MIN_PASSWORD_LENGTH} 个字符` }, 400, cors);
    }
    if (username.length > MAX_USERNAME_LENGTH) {
        return jsonResponse({ error: "bad_request", message: `显示名称最长 ${MAX_USERNAME_LENGTH} 个字符` }, 400, cors);
    }

    const hashed = await hashPassword(password);
    const sealed = await sealPassword(env, password);
    const accounts = await commitAccounts(env, (data) => {
        if (data[login]) {
            throw new HttpError(409, "account_exists", `账户名称 ${login} 已被占用`);
        }
        if (isReservedLogin(login, env)) {
            throw new HttpError(409, "account_reserved", `账户名称 ${login} 是保留名称，请换一个`);
        }
        if (Object.keys(data).length >= MAX_ACCOUNTS) {
            throw new HttpError(403, "forbidden", `账户数量已达上限（${MAX_ACCOUNTS}）`);
        }

        data[login] = {
            uid: nextUidFrom(data),
            username: username || login,
            password: hashed,
            money: "0.00",
            trades: []
        };
        if (sealed) {
            data[login].passwordSealed = sealed;
        }

        return `创建账户：${login}`;
    });

    const now = Math.floor(Date.now() / 1000);
    const ttl = Number(env.TOKEN_TTL_SECONDS || DEFAULT_TTL);
    const token = await signToken({ sub: login, iat: now, exp: now + ttl, iss: "vtx-api" }, env.SIGNING_SECRET);

    const recorded = await recordLoginLocationSafely(env, login, request, body.geo);
    const created = recorded.accounts && recorded.accounts[login] ? recorded.accounts[login] : accounts[login];

    return jsonResponse({
        token,
        expiresAt: new Date((now + ttl) * 1000).toISOString(),
        login,
        created: true,
        account: selfAccount(created)
    }, 201, cors);
}

async function handleTrade(request, env, cors, login) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }

    const target = login || session.payload.sub;

    if (session.payload.sub !== target) {
        return jsonResponse({ error: "forbidden", message: "只能给自己的账户记账" }, 403, cors);
    }

    if (!canWrite(env)) {
        return jsonResponse({ error: "write_unavailable", message: "服务端未配置 ACCOUNTS_KV 或 GITHUB_TOKEN，无法写入" }, 503, cors);
    }

    if (throttled(tradeAttempts, clientIp(request), TRADE_WINDOW_MS, TRADE_MAX_ATTEMPTS)) {
        return jsonResponse({ error: "too_many_requests", message: "记账过于频繁，请稍后再试" }, 429, cors);
    }

    const body = await readJsonBody(request);

    if (!body || typeof body !== "object" || Array.isArray(body)) {
        return jsonResponse({ error: "bad_request", message: "请求体必须是一个 JSON 对象" }, 400, cors);
    }

    const type = String(body.type || "").trim().toLowerCase();

    if (type !== "payment" && type !== "receipt") {
        return jsonResponse({ error: "bad_request", message: "type 必须是 payment（付款）或 receipt（收款）" }, 400, cors);
    }

    const amountCents = toCents(body.amount);

    if (amountCents === null || amountCents <= 0) {
        return jsonResponse({ error: "bad_request", message: "amount 必须是大于 0 的数字，最多两位小数" }, 400, cors);
    }
    if (amountCents > MAX_TRADE_CENTS) {
        return jsonResponse({ error: "bad_request", message: `单笔金额不能超过 ${fromCents(MAX_TRADE_CENTS)} VTX` }, 400, cors);
    }

    if (type === "receipt") {
        return jsonResponse({ error: "receipt_code_required", message: "收款必须使用收款码；不能直接给自己的账户加余额" }, 403, cors);
    }
    const password = String(body.password ?? "");
    const isPayment = type === "payment";

    // 付款要密码二次确认；收款只允许通过收款码，不需要收款方密码
    if (isPayment && !password) {
        return jsonResponse({ error: "bad_request", message: "缺少 password：付款需要密码确认" }, 400, cors);
    }

    const party = String(body.party ?? body.counterparty ?? "").trim();

    if (!party) {
        return jsonResponse({ error: "bad_request", message: "缺少 party：付款填去向，收款填来源" }, 400, cors);
    }
    if (party.length > MAX_PARTY_LENGTH) {
        return jsonResponse({ error: "bad_request", message: `party 最长 ${MAX_PARTY_LENGTH} 个字符` }, 400, cors);
    }

    const description = String(body.description ?? "").trim();

    if (description.length > MAX_DESCRIPTION_LENGTH) {
        return jsonResponse({ error: "bad_request", message: `description 最长 ${MAX_DESCRIPTION_LENGTH} 个字符` }, 400, cors);
    }

    const name = String(body.name ?? (type === "payment" ? "付款" : "收款")).trim();

    if (!name || name.length > MAX_TRADE_NAME_LENGTH) {
        return jsonResponse({ error: "bad_request", message: `name 必须为 1-${MAX_TRADE_NAME_LENGTH} 个字符` }, 400, cors);
    }

    let trade = null;

    const accounts = await commitAccounts(env, async (data) => {
        const account = data[target];

        if (!account) {
            throw new HttpError(404, "not_found", "账户不存在");
        }

        if (isPayment && !(await verifyPasswordValue(account.password, password))) {
            throw new HttpError(400, "invalid_password", "密码不正确，付款已取消");
        }

        const balanceCents = toCents(account.money) ?? 0;

        if (isPayment && balanceCents < amountCents) {
            throw new HttpError(400, "insufficient_funds", `余额不足，当前余额 ${fromCents(balanceCents)} VTX`);
        }

        const username = String(account.username || target);
        const signed = `${isPayment ? "-" : "+"}${fromCents(amountCents)}`;

        trade = {
            name,
            description,
            time: shanghaiTimestamp(),
            from: isPayment ? username : party,
            to: isPayment ? party : username,
            price: signed
        };

        account.trades = Array.isArray(account.trades) ? account.trades : [];
        account.trades.push(trade);
        account.money = addMoney(account.money, isPayment ? -amountCents : amountCents);

        return `${name}：${username} ${signed} VTX`;
    });

    return jsonResponse({
        ok: true,
        login: target,
        trade,
        account: publicAccount(accounts[target])
    }, 200, cors);
}

function requireOwnAccount(accounts, login) {
    const account = accounts[login];

    if (!account) {
        throw new HttpError(404, "not_found", "账户不存在");
    }

    return account;
}

async function checkPassword(account, password) {
    if (!(await verifyPasswordValue(account.password, password))) {
        throw new HttpError(400, "invalid_password", "账户密码不正确");
    }
}

/* 旧账户首次用明文密码登录成功后，把记录换成 PBKDF2 哈希 */
async function upgradePasswordHash(env, login, password) {
    if (!canWrite(env)) {
        return;
    }
    try {
        const hashed = await hashPassword(password);
        const sealed = await sealPassword(env, password);
        await commitAccounts(env, (data) => {
            const account = data[login];
            if (!account) {
                return `登录：${login}`;
            }
            if (!isPasswordHashed(account.password)) {
                account.password = hashed;
            }
            /* 1.4.0：登录时手里就有明文密码，顺手给老账户补一份可显示的加密副本 */
            if (sealed && !account.passwordSealed) {
                account.passwordSealed = sealed;
            }
            return `登录：${login}`;
        });
    } catch (error) {
        /* 升级失败不能影响登录本身 */
    }
}

function pushTrade(account, trade) {
    account.trades = Array.isArray(account.trades) ? account.trades : [];
    account.trades.push(trade);
    return trade;
}

async function handleUpdateUsername(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }

    if (throttled(writeAttempts, clientIp(request), WRITE_WINDOW_MS, WRITE_MAX_ATTEMPTS)) {
        return jsonResponse({ error: "too_many_requests", message: "操作过于频繁，请稍后再试" }, 429, cors);
    }

    const body = plainObject(await readJsonBody(request));
    const username = String(body.username ?? "").trim();
    const login = session.payload.sub;

    if (username.length < 2 || username.length > MAX_USERNAME_LENGTH) {
        return jsonResponse({ error: "bad_request", message: `用户名需要 2-${MAX_USERNAME_LENGTH} 个字符` }, 400, cors);
    }

    const accounts = await commitAccounts(env, (data) => {
        const account = requireOwnAccount(data, login);

        if (String(account.username || "") === username) {
            throw new HttpError(400, "bad_request", "新用户名与当前用户名相同");
        }

        account.username = username;
        return `更改用户名：${login} → ${username}`;
    });

    return jsonResponse({ ok: true, login, account: selfAccount(accounts[login]) }, 200, cors);
}

async function handleUpdatePassword(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }

    if (throttled(loginAttempts, clientIp(request), LOGIN_WINDOW_MS, LOGIN_MAX_ATTEMPTS)) {
        return jsonResponse({ error: "too_many_requests", message: "尝试过于频繁，请稍后再试" }, 429, cors);
    }

    const body = plainObject(await readJsonBody(request));
    const currentPassword = String(body.currentPassword ?? "");
    const newPassword = String(body.newPassword ?? "");
    const login = session.payload.sub;

    if (newPassword.length < MIN_PASSWORD_LENGTH) {
        return jsonResponse({ error: "bad_request", message: `新密码至少 ${MIN_PASSWORD_LENGTH} 个字符` }, 400, cors);
    }
    if (newPassword.length > 128) {
        return jsonResponse({ error: "bad_request", message: "新密码最长 128 个字符" }, 400, cors);
    }

    const hashedPassword = await hashPassword(newPassword);
    const sealedPassword = await sealPassword(env, newPassword);

    await commitAccounts(env, async (data) => {
        const account = requireOwnAccount(data, login);

        await checkPassword(account, currentPassword);
        account.password = hashedPassword;
        if (sealedPassword) {
            account.passwordSealed = sealedPassword;
        } else {
            delete account.passwordSealed;
        }

        return `修改密码：${login}`;
    });

    return jsonResponse({ ok: true, login }, 200, cors);
}

/* 15.1.0：BGM 听歌赚钱。服务端只按真实时间发奖，客户端每 20 秒调用一次。 */
const BGM_REWARD_CENTS = 1;
const BGM_REWARD_INTERVAL_MS = 20000;
const BGM_MIN_ELAPSED_MS = 18500;

async function handleBgmStart(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const login = session.payload.sub;
    const now = Date.now();
    const accounts = await commitAccounts(env, async (data) => {
        const account = requireOwnAccount(data, login);
        const previous = account.bgm && typeof account.bgm === "object" ? account.bgm : {};
        account.bgm = {
            startedAt: now,
            lastAt: now,
            seconds: Number(previous.seconds) || 0,
            earnedCents: Number(previous.earnedCents) || 0
        };
        return `BGM 开始播放：${login}`;
    });
    return jsonResponse({
        ok: true,
        login,
        intervalMs: BGM_REWARD_INTERVAL_MS,
        rewardCents: BGM_REWARD_CENTS,
        earnedCents: Number(accounts[login] && accounts[login].bgm && accounts[login].bgm.earnedCents) || 0
    }, 200, cors);
}

async function handleBgmReward(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const login = session.payload.sub;
    const now = Date.now();
    let result = { earned: 0, totalEarned: 0, balance: "", intervalMs: BGM_REWARD_INTERVAL_MS };

    const accounts = await commitAccounts(env, async (data) => {
        const account = requireOwnAccount(data, login);
        const bgm = account.bgm && typeof account.bgm === "object" ? account.bgm : null;
        if (!bgm) {
            throw new HttpError(400, "bgm_not_started", "请先开始播放 BGM");
        }
        const lastAt = Number(bgm.lastAt) || 0;
        const elapsed = now - lastAt;
        const minElapsed = Number.isFinite(Number(env.BGM_MIN_ELAPSED_MS)) && env.BGM_MIN_ELAPSED_MS !== undefined
            ? Number(env.BGM_MIN_ELAPSED_MS)
            : BGM_MIN_ELAPSED_MS;
        if (elapsed < minElapsed) {
            result = {
                earned: 0,
                totalEarned: Number(bgm.earnedCents) || 0,
                balance: account.money || "0.00",
                intervalMs: BGM_REWARD_INTERVAL_MS,
                nextIn: Math.max(0, BGM_REWARD_INTERVAL_MS - elapsed)
            };
            return `BGM 未满 20 秒：${login}`;
        }
        account.money = addMoney(account.money, BGM_REWARD_CENTS);
        bgm.earnedCents = (Number(bgm.earnedCents) || 0) + BGM_REWARD_CENTS;
        bgm.seconds = (Number(bgm.seconds) || 0) + Math.floor(BGM_REWARD_INTERVAL_MS / 1000);
        bgm.lastAt = now;
        account.bgm = bgm;
        result = {
            earned: BGM_REWARD_CENTS,
            totalEarned: bgm.earnedCents,
            balance: account.money,
            intervalMs: BGM_REWARD_INTERVAL_MS
        };
        return `BGM 听歌奖励：${login} +${fromCents(BGM_REWARD_CENTS)} VTX`;
    });

    return jsonResponse({
        ok: true,
        login,
        ...result,
        bgm: accounts[login] && accounts[login].bgm ? {
            seconds: Number(accounts[login].bgm.seconds) || 0,
            earnedCents: Number(accounts[login].bgm.earnedCents) || 0
        } : null
    }, 200, cors);
}

async function handleCheckin(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }

    if (throttled(writeAttempts, clientIp(request), WRITE_WINDOW_MS, WRITE_MAX_ATTEMPTS)) {
        return jsonResponse({ error: "too_many_requests", message: "操作过于频繁，请稍后再试" }, 429, cors);
    }

    const login = session.payload.sub;
    const date = shanghaiDate();

    let trade = null;

    const accounts = await commitAccounts(env, (data) => {
        const account = requireOwnAccount(data, login);
        const trades = Array.isArray(account.trades) ? account.trades : [];

        if (trades.some((item) => item && item.name === "每日签到" && String(item.time).startsWith(date))) {
            throw new HttpError(400, "already_checked_in", "今天已经签到过了");
        }

        const balance = toCents(account.money) ?? 0;
        account.money = addMoney(account.money, 500);

        trade = pushTrade(account, {
            name: "每日签到",
            description: "每日签到奖励",
            price: "+5.00",
            time: date,
            from: "官方",
            to: account.username || login
        });

        return `签到：${login} +5.00 VTX`;
    });

    return jsonResponse({ ok: true, login, trade, account: selfAccount(accounts[login]) }, 200, cors);
}

async function handleTransfer(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }

    if (throttled(tradeAttempts, clientIp(request), TRADE_WINDOW_MS, TRADE_MAX_ATTEMPTS)) {
        return jsonResponse({ error: "too_many_requests", message: "转账过于频繁，请稍后再试" }, 429, cors);
    }

    const login = session.payload.sub;
    const body = plainObject(await readJsonBody(request));
    const target = String(body.to ?? body.recipient ?? "").trim();
    const amountCents = toCents(body.amount);
    const password = String(body.password ?? "");
    const description = String(body.description ?? body.note ?? "").trim() || "账户转账";

    if (!target) {
        return jsonResponse({ error: "bad_request", message: "缺少 to：请填写收款账户" }, 400, cors);
    }
    if (target === login) {
        return jsonResponse({ error: "bad_request", message: "不能给自己转账" }, 400, cors);
    }
    if (amountCents === null || amountCents <= 0) {
        return jsonResponse({ error: "bad_request", message: "amount 必须是大于 0 的数字，最多两位小数" }, 400, cors);
    }
    if (amountCents > MAX_TRADE_CENTS) {
        return jsonResponse({ error: "bad_request", message: `单笔金额不能超过 ${fromCents(MAX_TRADE_CENTS)} VTX` }, 400, cors);
    }
    if (!password) {
        return jsonResponse({ error: "bad_request", message: "缺少 password：转账需要密码确认" }, 400, cors);
    }
    if (description.length > MAX_DESCRIPTION_LENGTH) {
        return jsonResponse({ error: "bad_request", message: `description 最长 ${MAX_DESCRIPTION_LENGTH} 个字符` }, 400, cors);
    }

    const price = fromCents(amountCents);
    const time = shanghaiTimestamp();
    let senderTrade = null;
    let targetName = "";

    const accounts = await commitAccounts(env, async (data) => {
        const sender = requireOwnAccount(data, login);
        const receiver = data[target];

        await checkPassword(sender, password);

        if (!receiver) {
            throw new HttpError(404, "not_found", `收款账户 ${target} 不存在`);
        }

        const senderBalance = toCents(sender.money) ?? 0;
        if (senderBalance < amountCents) {
            throw new HttpError(400, "insufficient_funds", `余额不足，当前余额 ${fromCents(senderBalance)} VTX`);
        }

        const senderName = String(sender.username || login);
        targetName = String(receiver.username || target);
        const common = { name: "转账", description, time, from: senderName, to: targetName };

        sender.money = addMoney(sender.money, -amountCents);
        receiver.money = addMoney(receiver.money, amountCents);

        senderTrade = pushTrade(sender, { ...common, price: `-${price}` });
        pushTrade(receiver, { ...common, price: `+${price}` });

        return `转账：${senderName} → ${targetName} ${price} VTX`;
    });

    return jsonResponse({
        ok: true,
        login,
        trade: senderTrade,
        target: { login: target, username: targetName, account: publicAccount(accounts[target]) },
        account: selfAccount(accounts[login])
    }, 200, cors);
}

async function handleWithdraw(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }

    if (throttled(tradeAttempts, clientIp(request), TRADE_WINDOW_MS, TRADE_MAX_ATTEMPTS)) {
        return jsonResponse({ error: "too_many_requests", message: "提款过于频繁，请稍后再试" }, 429, cors);
    }

    const login = session.payload.sub;
    const body = plainObject(await readJsonBody(request));
    const amountCents = toCents(body.amount);
    const password = String(body.password ?? "");

    if (amountCents === null || amountCents <= 0) {
        return jsonResponse({ error: "bad_request", message: "amount 必须是大于 0 的数字，最多两位小数" }, 400, cors);
    }
    if (!password) {
        return jsonResponse({ error: "bad_request", message: "缺少 password：提款需要密码确认" }, 400, cors);
    }

    const amount = fromCents(amountCents);
    const time = shanghaiTimestamp();
    let trade = null;
    let username = login;

    const accounts = await commitAccounts(env, async (data) => {
        const account = requireOwnAccount(data, login);

        await checkPassword(account, password);

        const balance = toCents(account.money) ?? 0;
        if (balance < amountCents) {
            throw new HttpError(400, "insufficient_funds", `余额不足，当前余额 ${fromCents(balance)} VTX`);
        }

        username = String(account.username || login);
        account.money = addMoney(account.money, -amountCents);
        trade = pushTrade(account, {
            name: "提款",
            description: "线下提款",
            price: `-${amount}`,
            time,
            from: username,
            to: "XRingCR"
        });

        return `提款：${username} -${amount} VTX`;
    });

    return jsonResponse({
        ok: true,
        login,
        trade,
        receipt: `提款成功：${amount}VTX，请不要关闭此窗口，请将此窗口截图在XRingCR群中发给群主，次日将在学校给您纸币。提款时间：${time}`,
        account: selfAccount(accounts[login])
    }, 200, cors);
}

async function handleBilling(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }

    if (throttled(tradeAttempts, clientIp(request), TRADE_WINDOW_MS, TRADE_MAX_ATTEMPTS)) {
        return jsonResponse({ error: "too_many_requests", message: "记账过于频繁，请稍后再试" }, 429, cors);
    }

    const login = session.payload.sub;
    const body = plainObject(await readJsonBody(request));
    const type = String(body.type ?? "charge").trim().toLowerCase();
    const amountCents = toCents(body.amount);
    const name = String(body.name ?? "").trim().slice(0, MAX_TRADE_NAME_LENGTH);
    const description = String(body.description ?? "").trim().slice(0, MAX_DESCRIPTION_LENGTH);

    if (type !== "charge" && type !== "refund") {
        return jsonResponse({ error: "bad_request", message: "type 必须是 charge（扣费）或 refund（退款）" }, 400, cors);
    }
    if (amountCents === null || amountCents <= 0) {
        return jsonResponse({ error: "bad_request", message: "amount 必须是大于 0 的数字，最多两位小数" }, 400, cors);
    }
    if (amountCents > MAX_TRADE_CENTS) {
        return jsonResponse({ error: "bad_request", message: `单笔金额不能超过 ${fromCents(MAX_TRADE_CENTS)} VTX` }, 400, cors);
    }
    if (!name) {
        return jsonResponse({ error: "bad_request", message: "缺少 name：请填写这笔记录的名称" }, 400, cors);
    }

    const isCharge = type === "charge";
    let trade = null;

    const accounts = await commitAccounts(env, (data) => {
        const account = requireOwnAccount(data, login);
        const balance = toCents(account.money) ?? 0;

        if (isCharge && balance < amountCents) {
            throw new HttpError(400, "insufficient_funds", `余额不足，当前余额 ${fromCents(balance)} VTX`);
        }

        const username = String(account.username || login);
        const price = fromCents(amountCents);

        account.money = addMoney(account.money, isCharge ? -amountCents : amountCents);
        trade = pushTrade(account, {
            name,
            description,
            price: `${isCharge ? "-" : "+"}${price}`,
            time: shanghaiTimestamp(),
            from: isCharge ? username : "官方",
            to: isCharge ? "AI" : username
        });

        return `${name}：${username} ${isCharge ? "-" : "+"}${price} VTX`;
    });

    return jsonResponse({ ok: true, login, trade, account: selfAccount(accounts[login]) }, 200, cors);
}

async function handlePurchase(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }

    if (throttled(tradeAttempts, clientIp(request), TRADE_WINDOW_MS, TRADE_MAX_ATTEMPTS)) {
        return jsonResponse({ error: "too_many_requests", message: "操作过于频繁，请稍后再试" }, 429, cors);
    }

    const login = session.payload.sub;
    const body = plainObject(await readJsonBody(request));
    const itemKey = String(body.id ?? body.item ?? "").trim().slice(0, 60);
    const quantity = Math.floor(Number(body.quantity || 0));
    const password = String(body.password ?? "");
    const description = String(body.description ?? "").trim().slice(0, MAX_DESCRIPTION_LENGTH);

    if (!itemKey) {
        return jsonResponse({ error: "bad_request", message: "缺少 id：请填写商品 ID" }, 400, cors);
    }
    if (!Number.isFinite(quantity) || quantity <= 0) {
        return jsonResponse({ error: "bad_request", message: "quantity 必须是大于 0 的整数" }, 400, cors);
    }
    if (quantity > SHOP_MAX_QUANTITY) {
        return jsonResponse({ error: "bad_request", message: `一次最多购买 ${SHOP_MAX_QUANTITY} 件` }, 400, cors);
    }
    if (!password) {
        return jsonResponse({ error: "bad_request", message: "缺少 password：购买需要密码确认" }, 400, cors);
    }

    // 1.2.0：价格只认仓库里的 shop.json，不再相信客户端传来的 amount
    const catalog = await loadShopCatalog(request, env);
    const product = findShopItem(catalog, itemKey);

    if (!product) {
        return jsonResponse({ error: "item_not_found", message: "商品不存在或已下架，请刷新页面" }, 404, cors);
    }

    if (product.virtual && quantity !== 1) {
        return jsonResponse({ error: "bad_request", message: "XOS 云电脑 / 云手机授权和同捆包一次只能购买 1 份" }, 400, cors);
    }

    if (product.merchant && product.ownerLogin === login) {
        return jsonResponse({ error: "self_purchase", message: "不能购买自己上架的商品" }, 400, cors);
    }

    let bundleProducts = [];
    if (product.bundle) {
        const ids = [...new Set(product.bundleItems || [])];
        if (ids.length < 2 || ids.includes(product.id)) {
            return jsonResponse({ error: "unsupported_bundle", message: "同捆包至少需要包含两个不同的商品" }, 400, cors);
        }
        bundleProducts = ids.map((id) => findShopItem(catalog, id)).filter(Boolean);
        if (bundleProducts.length !== ids.length) {
            return jsonResponse({ error: "unsupported_bundle", message: "同捆包中有商品已下架" }, 400, cors);
        }
        if (bundleProducts.some((item) => item.bundle)) {
            return jsonResponse({ error: "unsupported_bundle", message: "同捆包不能嵌套另一个同捆包" }, 400, cors);
        }
    }

    let amountCents = product.cents * quantity;
    if (!Number.isFinite(amountCents) || amountCents < 0
        || (amountCents === 0 && product.type !== "xosapp")
        || amountCents > MAX_TRADE_CENTS) {
        return jsonResponse({ error: "bad_request", message: "订单金额不合法" }, 400, cors);
    }

    let amount = fromCents(amountCents);
    const time = shanghaiTimestamp();
    let trade = null;
    let remaining = null;
    let xosUpgraded = false;

    const accounts = await commitAccounts(env, async (data) => {
        const account = requireOwnAccount(data, login);

        await checkPassword(account, password);

        const seller = product.merchant ? requireOwnAccount(data, product.ownerLogin) : null;

        let xosUpgradeIndex = -1;
        if (product.virtual && product.xosEdition && product.xosFormFactor !== "phone") {
            const devices = xosDevicesOf(account);
            const targetGeneration = Number(product.xosGeneration) || 1;
            if (targetGeneration === 2 || targetGeneration === 3 || targetGeneration === 5 || targetGeneration === 6 || targetGeneration === 7) {
                const upgradeFrom = targetGeneration - 1;
                xosUpgradeIndex = devices.findIndex((device) => Number(device.generation) === upgradeFrom
                    && device.formFactor !== "phone"
                    && device.edition === product.xosEdition);
                if (xosUpgradeIndex >= 0) {
                    xosUpgraded = true;
                    const upgradeCents = toCents(product.xosUpgradePrice);
                    amountCents = upgradeCents === null ? 2500 : upgradeCents;
                    amount = fromCents(amountCents);
                }
            }
        }

        const memberTier = membershipTier(account);
        if (memberTier && (product.xosEdition || product.xosFormFactor) && product.xosFormFactor !== "phone") {
            amountCents = Math.max(0, Math.round(amountCents * memberTier.xosDiscount));
            amount = fromCents(amountCents);
        }
        const balance = toCents(account.money) ?? 0;
        if (balance < amountCents) {
            throw new HttpError(400, "insufficient_funds", `余额不足，当前余额 ${fromCents(balance)} VTX`);
        }

        if (product.bundle) {
            for (const bundled of bundleProducts) {
                if (bundled.virtual || !hasKv(env)) continue;
                const stockKey = shopStockKey(bundled.id);
                const stored = await env.ACCOUNTS_KV.get(stockKey);
                const parsed = Number(stored);
                const current = stored === null || stored === undefined || !Number.isFinite(parsed)
                    ? bundled.stock
                    : Math.max(0, Math.floor(parsed));
                if (current < 1) {
                    throw new HttpError(400, "out_of_stock", `同捆包中的「${bundled.name}」库存不足`);
                }
                await env.ACCOUNTS_KV.put(stockKey, String(current - 1));
            }
        } else if (!product.virtual && hasKv(env)) {
            const stockKey = shopStockKey(product.id);
            const stored = await env.ACCOUNTS_KV.get(stockKey);
            const parsed = Number(stored);
            const current = stored === null || stored === undefined || !Number.isFinite(parsed)
                ? product.stock
                : Math.max(0, Math.floor(parsed));

            if (current < quantity) {
                throw new HttpError(400, "out_of_stock", `库存不足，当前只剩 ${current} 件`);
            }

            remaining = current - quantity;
            await env.ACCOUNTS_KV.put(stockKey, String(remaining));
        }

        account.money = addMoney(account.money, -amountCents);
        trade = pushTrade(account, {
            name: "购买商品",
            description: description || `${product.name} ×${quantity}`,
            price: `-${amount}`,
            time,
            from: account.username || login,
            to: product.merchant ? product.shopName : "XRingCR"
        });

        if (seller) {
            seller.money = addMoney(seller.money, amountCents);
            pushTrade(seller, {
                name: "商品售出",
                description: `${product.name} ×${quantity} 售予 ${account.username || login}`,
                price: `+${amount}`,
                time,
                from: product.shopName,
                to: seller.username || product.ownerLogin
            });
        }

        if (product.bundle) {
            const isXosBundle = bundleProducts.every((item) => item
                && (item.xosFormFactor || item.xosEdition || String(item.type || "").startsWith("xos")));
            if (isXosBundle) {
                const devices = xosDevicesOf(account);
                for (const bundled of bundleProducts) {
                    devices.push(xosLicenseFromProduct(bundled, time));
                }
                if (devices.length) {
                    account.xosDevices = devices;
                    account.xos = devices[devices.length - 1];
                    account.xosDeviceId = account.xos.id;
                }
            } else {
                const library = Array.isArray(account.library) ? account.library : [];
                for (const bundled of bundleProducts) {
                    if (!library.some((entry) => entry && entry.id === bundled.id)) {
                        library.push({ id: bundled.id, name: bundled.name, at: time, price: bundled.price });
                    }
                }
                account.library = library;
            }
        } else if (product.type === "xosapp") {
            // 15.1.0：共享文件等 XOS 软件的免费获取 / 更新授权
            const apps = Array.isArray(account.xosApps) ? account.xosApps : [];
            if (apps.some((entry) => entry && entry.productId === product.id)) {
                throw new HttpError(400, "already_owned", "已经获取过这个软件，无需重复获取");
            }
            const devices = xosDevicesOf(account);
            if (product.appScope === "xphone" && !devices.some((device) => device.formFactor === "phone" && device.phonePro)) {
                throw new HttpError(400, "device_required", "需要先拥有 XPhone 1 Pro 才能获取这个软件");
            }
            if (product.appScope === "pc-v4" && !devices.some((device) => device.formFactor !== "phone" && Number(device.generation) >= 5)) {
                throw new HttpError(400, "device_required", "需要先拥有任意一台 XOS PC V4 26H4 才能获取这个更新");
            }
            apps.push({
                appId: product.appId,
                scope: product.appScope,
                action: product.appAction,
                productId: product.id,
                at: time
            });
            account.xosApps = apps;
        } else if (product.virtual && product.xosEdition) {
            const devices = xosDevicesOf(account);
            const license = xosLicenseFromProduct(product, time);
            if (xosUpgradeIndex >= 0 && devices[xosUpgradeIndex]) {
                const old = devices[xosUpgradeIndex];
                license.id = old.id;
                license.upgradedFrom = old.productId || "";
                devices[xosUpgradeIndex] = license;
            } else {
                devices.push(license);
            }
            account.xosDevices = devices;
            account.xos = license;
            account.xosDeviceId = license.id;
        }

        return `购买商品：${account.username || login} 购买 ${product.name} ×${quantity}`;
    });

    return jsonResponse({
        ok: true,
        login,
        trade,
        item: { id: product.id, name: product.name, unitPrice: fromCents(amountCents), quantity },
        stock: remaining === null ? null : { id: product.id, remaining },
        receipt: product.merchant
            ? `购买成功：${product.name} ×${quantity}，共 ${amount} VTX。订单已提交给商家「${product.shopName}」，请按商家说明联系取货/发货。购买时间：${time}`
            : product.type === "xosapp"
                ? `已获取：${product.name}，共 ${amount} VTX（免费）。打开 xos.html，在「共享文件」中使用；设备间互传需要双方同时打开「共享文件」。购买时间：${time}`
                : product.bundle
                    ? `购买成功：${product.name}，共 ${amount} VTX。包含：${bundleProducts.map((item) => item.name).join("、")}。打开 xos.html 即可在设备列表中看到这些设备。购买时间：${time}`
                    : product.virtual
                        ? `购买成功：${product.name}${xosUpgraded
                            ? (Number(product.xosGeneration) >= 5
                                ? "（V3.1 26H3 Snapshot 1 → V4 26H4 升级）"
                                : Number(product.xosGeneration) >= 3 ? "（26H2 → 26H3 V2.1 免费升级）" : "（XOS1 → XOS2 升级）")
                            : (product.xosFormFactor === "phone" ? "（新增一台云手机）" : "（新增一台云电脑）")}，共 ${amount} VTX。打开 xos.html 即可使用。购买时间：${time}`
                        : `购买成功：${product.name} ×${quantity}，共 ${amount} VTX，请不要关闭此窗口，请将此窗口截图在XRingCR群中发给群主，次日将在学校给你商品。购买时间：${time}`,
        account: selfAccount(accounts[login])
    }, 200, cors);
}

/* ───────── 5.3.0：XOS 云端文件（Workers KV，跨设备同步） ───────── */

function xosIndexKey(login) {
    return `${XOS_INDEX_PREFIX}${login}`;
}

function xosFileKey(login, id) {
    return `${XOS_FILE_PREFIX}${login}:${id}`;
}

function normalizeXosFilePath(raw) {
    const path = String(raw || "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!path || path.length > XOS_FILE_PATH_MAX || path.includes("..") || /[\u0000-\u001f]/.test(path)) {
        return "";
    }
    return path;
}

function xosFileView(meta) {
    return {
        id: String(meta.id || ""),
        path: String(meta.path || ""),
        name: String(meta.name || ""),
        type: String(meta.type || "text/plain"),
        size: Number(meta.size) || 0,
        updated: Number(meta.updated) || 0
    };
}

function xosContentSize(content) {
    return new TextEncoder().encode(String(content || "")).length;
}

async function readXosIndex(env, login) {
    const value = await env.ACCOUNTS_KV.get(xosIndexKey(login), "json");
    return Array.isArray(value) ? value.filter((item) => item && XOS_FILE_ID_PATTERN.test(String(item.id || ""))) : [];
}

async function requireXosAccount(env, login, cors) {
    const accounts = await loadAccounts(env);
    const account = accounts[login];
    if (!account) {
        return { error: jsonResponse({ error: "not_found", message: "账户不存在" }, 404, cors) };
    }
    if (!account.xos) {
        return { error: jsonResponse({ error: "xos_license_required", message: "需要先购买 XOS 云电脑" }, 403, cors) };
    }
    return { account };
}

async function handleXosFiles(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const login = session.payload.sub;
    const licensed = await requireXosAccount(env, login, cors);
    if (licensed.error) {
        return licensed.error;
    }

    if (request.method === "GET") {
        const index = await readXosIndex(env, login);
        const used = index.reduce((total, item) => total + (Number(item.size) || 0), 0);
        return jsonResponse({
            ok: true,
            files: index.map(xosFileView),
            quota: {
                usedBytes: used,
                quotaBytes: XOS_FILE_QUOTA_BYTES,
                maxFileBytes: XOS_FILE_MAX_BYTES,
                maxCount: XOS_FILE_MAX_COUNT
            }
        }, 200, cors);
    }

    if (request.method !== "POST") {
        return jsonResponse({ error: "method_not_allowed", message: "不支持的方法" }, 405, cors);
    }

    const body = plainObject(await readJsonBody(request));
    const path = normalizeXosFilePath(body.path);
    if (!path) {
        return jsonResponse({ error: "bad_request", message: "文件路径不合法" }, 400, cors);
    }
    const content = String(body.content == null ? "" : body.content);
    const size = xosContentSize(content);
    if (size > XOS_FILE_MAX_BYTES) {
        return jsonResponse({ error: "payload_too_large", message: `单个文件不能超过 ${Math.round(XOS_FILE_MAX_BYTES / 1024 / 1024)} MB` }, 413, cors);
    }
    const type = String(body.type || "text/plain").split(";")[0].trim().slice(0, 80) || "text/plain";

    const result = await withStoreLock(async () => {
        const index = await readXosIndex(env, login);
        const existing = index.find((item) => item.path === path) || null;
        const oldSize = existing ? Number(existing.size) || 0 : 0;
        const used = index.reduce((total, item) => total + (Number(item.size) || 0), 0);
        if (used - oldSize + size > XOS_FILE_QUOTA_BYTES) {
            return { error: jsonResponse({ error: "quota_exceeded", message: "XOS 云盘空间已满（100 MB）" }, 413, cors) };
        }
        if (!existing && index.length >= XOS_FILE_MAX_COUNT) {
            return { error: jsonResponse({ error: "too_many_files", message: `XOS 文件数量不能超过 ${XOS_FILE_MAX_COUNT} 个` }, 413, cors) };
        }
        const id = existing ? existing.id : `f_${randomCode(9)}`;
        const meta = {
            id,
            path,
            name: path.split("/").pop() || path,
            type,
            size,
            updated: Date.now()
        };
        await env.ACCOUNTS_KV.put(xosFileKey(login, id), content);
        if (existing) {
            Object.assign(existing, meta);
        } else {
            index.push(meta);
        }
        await env.ACCOUNTS_KV.put(xosIndexKey(login), JSON.stringify(index));
        return { file: meta };
    });

    if (result.error) {
        return result.error;
    }
    return jsonResponse({ ok: true, file: xosFileView(result.file) }, 201, cors);
}

async function handleXosFile(request, env, cors, id) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    if (!XOS_FILE_ID_PATTERN.test(id)) {
        return jsonResponse({ error: "bad_request", message: "文件 id 不合法" }, 400, cors);
    }
    const login = session.payload.sub;
    const licensed = await requireXosAccount(env, login, cors);
    if (licensed.error) {
        return licensed.error;
    }
    const index = await readXosIndex(env, login);
    const meta = index.find((item) => item.id === id);
    if (!meta) {
        return jsonResponse({ error: "not_found", message: "文件不存在" }, 404, cors);
    }

    if (request.method === "GET") {
        const content = await env.ACCOUNTS_KV.get(xosFileKey(login, id));
        if (content === null || content === undefined) {
            return jsonResponse({ error: "not_found", message: "文件内容不存在" }, 404, cors);
        }
        return jsonResponse({ ok: true, file: xosFileView(meta), content: String(content) }, 200, cors);
    }

    if (request.method === "PUT") {
        const body = plainObject(await readJsonBody(request));
        const content = String(body.content == null ? meta.content || "" : body.content);
        const size = xosContentSize(content);
        if (size > XOS_FILE_MAX_BYTES) {
            return jsonResponse({ error: "payload_too_large", message: `单个文件不能超过 ${Math.round(XOS_FILE_MAX_BYTES / 1024 / 1024)} MB` }, 413, cors);
        }
        const result = await withStoreLock(async () => {
            const latest = await readXosIndex(env, login);
            const current = latest.find((item) => item.id === id);
            if (!current) {
                return { error: jsonResponse({ error: "not_found", message: "文件不存在" }, 404, cors) };
            }
            const used = latest.reduce((total, item) => total + (Number(item.size) || 0), 0);
            if (used - (Number(current.size) || 0) + size > XOS_FILE_QUOTA_BYTES) {
                return { error: jsonResponse({ error: "quota_exceeded", message: "XOS 云盘空间已满（100 MB）" }, 413, cors) };
            }
            current.size = size;
            current.updated = Date.now();
            if (body.type) {
                current.type = String(body.type).split(";")[0].trim().slice(0, 80) || current.type;
            }
            await env.ACCOUNTS_KV.put(xosFileKey(login, id), content);
            await env.ACCOUNTS_KV.put(xosIndexKey(login), JSON.stringify(latest));
            return { file: current };
        });
        if (result.error) {
            return result.error;
        }
        return jsonResponse({ ok: true, file: xosFileView(result.file) }, 200, cors);
    }

    if (request.method === "DELETE") {
        await env.ACCOUNTS_KV.delete(xosFileKey(login, id));
        await withStoreLock(async () => {
            const latest = await readXosIndex(env, login);
            await env.ACCOUNTS_KV.put(xosIndexKey(login), JSON.stringify(latest.filter((item) => item.id !== id)));
        });
        return jsonResponse({ ok: true, removed: id }, 200, cors);
    }

    return jsonResponse({ error: "method_not_allowed", message: "不支持的方法" }, 405, cors);
}

/* 1.2.0：公开的商品库存（KV 里没有记录时回落到 shop.json 的库存） */
async function handleShopStock(request, env, cors) {
    const catalog = await loadShopCatalog(request, env);
    const stock = {};

    for (const item of catalog.values()) {
        stock[item.id] = item.stock;
    }

    if (hasKv(env)) {
        for (const id of Object.keys(stock)) {
            const stored = await env.ACCOUNTS_KV.get(shopStockKey(id));
            const parsed = Number(stored);
            if (stored !== null && stored !== undefined && Number.isFinite(parsed)) {
                stock[id] = Math.max(0, Math.floor(parsed));
            }
        }
    }

    return jsonResponse({ ok: true, version: VERSION, stock }, 200, cors);
}

/* ───────── 15.1.0：成为商铺 Beta ───────── */

function shopApplicationView(application, includeLogin) {
    const view = {
        id: application.id,
        name: application.name,
        description: application.description,
        status: application.status,
        createdAt: application.createdAt,
        reviewedAt: application.reviewedAt || 0,
        reviewedBy: application.reviewedBy || "",
        reviewNote: application.reviewNote || ""
    };
    if (includeLogin) view.login = application.login;
    return view;
}

async function readShopApplicationList(env) {
    const value = await env.ACCOUNTS_KV.get(SHOP_APPLICATIONS_KEY, "json");
    return Array.isArray(value) ? value.filter((item) => item && item.id && item.login) : [];
}

async function readApprovedShopList(env) {
    const value = await env.ACCOUNTS_KV.get(SHOPS_KEY, "json");
    return Array.isArray(value) ? value.filter((item) => item && item.id && item.name) : [];
}

async function handleShopApplication(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) return session.error;
    if (!hasKv(env)) {
        return jsonResponse({ error: "unavailable", message: "商铺服务暂不可用" }, 503, cors);
    }
    const login = session.payload.sub;

    if (request.method === "GET") {
        const applications = await readShopApplicationList(env);
        const shops = await readApprovedShopList(env);
        const mine = applications
            .filter((item) => item.login === login)
            .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))[0] || null;
        const shop = shops.find((item) => item.ownerLogin === login) || null;
        return jsonResponse({
            ok: true,
            application: mine ? shopApplicationView(mine, false) : null,
            shop: shop ? { id: shop.id, name: shop.name, description: shop.description, createdAt: shop.createdAt } : null
        }, 200, cors);
    }

    if (request.method !== "POST") {
        return jsonResponse({ error: "method_not_allowed", message: "不支持的方法" }, 405, cors);
    }

    const body = plainObject(await readJsonBody(request));
    const name = String(body.name || "").trim();
    const description = String(body.description || "").trim();
    if (name.length < 2 || name.length > SHOP_APPLICATION_NAME_MAX || /[\u0000-\u001f]/.test(name)) {
        return jsonResponse({ error: "bad_request", message: `商铺名称需要 2–${SHOP_APPLICATION_NAME_MAX} 个字符` }, 400, cors);
    }
    if (description.length < 5 || description.length > SHOP_APPLICATION_DESCRIPTION_MAX) {
        return jsonResponse({ error: "bad_request", message: `商铺简介需要 5–${SHOP_APPLICATION_DESCRIPTION_MAX} 个字符` }, 400, cors);
    }

    const result = await withStoreLock(async () => {
        const applications = await readShopApplicationList(env);
        const mine = applications.filter((item) => item.login === login);
        if (mine.some((item) => item.status === "pending")) {
            return { error: jsonResponse({ error: "already_pending", message: "你已经有一份待审核的商铺申请" }, 409, cors) };
        }
        if (mine.some((item) => item.status === "approved")) {
            return { error: jsonResponse({ error: "already_shop", message: "你已经是认证商铺，无需重复申请" }, 409, cors) };
        }
        if (applications.length >= SHOP_APPLICATION_MAX) {
            return { error: jsonResponse({ error: "too_many_applications", message: "商铺申请数量已满" }, 413, cors) };
        }
        const application = {
            id: `sa_${randomCode(10)}`,
            login,
            name,
            description,
            status: "pending",
            createdAt: Date.now(),
            reviewedAt: 0,
            reviewedBy: "",
            reviewNote: ""
        };
        applications.push(application);
        await env.ACCOUNTS_KV.put(SHOP_APPLICATIONS_KEY, JSON.stringify(applications));
        return { application };
    });

    if (result.error) return result.error;
    return jsonResponse({ ok: true, application: shopApplicationView(result.application, false) }, 201, cors);
}

async function handlePublicShops(request, env, cors) {
    if (!hasKv(env)) {
        return jsonResponse({ ok: true, shops: [] }, 200, cors);
    }
    const shops = await readApprovedShopList(env);
    return jsonResponse({
        ok: true,
        shops: shops.slice(0, 100).map((shop) => ({
            id: shop.id,
            name: shop.name,
            description: shop.description,
            createdAt: shop.createdAt
        }))
    }, 200, cors);
}

async function handleAdminShopApplications(request, env, cors) {
    const session = await requireAdmin(request, env, cors);
    if (session.error) return session.error;
    if (!hasKv(env)) {
        return jsonResponse({ ok: true, applications: [] }, 200, cors);
    }
    const applications = await readShopApplicationList(env);
    applications.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
    return jsonResponse({
        ok: true,
        applications: applications.map((item) => shopApplicationView(item, true))
    }, 200, cors);
}

async function handleAdminShopReview(request, env, cors, id) {
    const session = await requireAdmin(request, env, cors);
    if (session.error) return session.error;
    if (!hasKv(env)) {
        return jsonResponse({ error: "unavailable", message: "商铺服务暂不可用" }, 503, cors);
    }
    const body = plainObject(await readJsonBody(request));
    const action = String(body.action || "").trim();
    const note = String(body.note || "").trim().slice(0, 300);
    if (action !== "approve" && action !== "reject") {
        return jsonResponse({ error: "bad_request", message: "action 必须是 approve 或 reject" }, 400, cors);
    }

    const result = await withStoreLock(async () => {
        const applications = await readShopApplicationList(env);
        const shops = await readApprovedShopList(env);
        const application = applications.find((item) => item.id === id);
        if (!application) {
            return { error: jsonResponse({ error: "not_found", message: "商铺申请不存在" }, 404, cors) };
        }
        if (application.status !== "pending") {
            return { error: jsonResponse({ error: "already_reviewed", message: "该申请已经审核过" }, 409, cors) };
        }

        application.reviewedAt = Date.now();
        application.reviewedBy = adminLogin(env);
        application.reviewNote = note;

        if (action === "approve") {
            const duplicate = shops.some((shop) => shop.name.toLowerCase() === application.name.toLowerCase());
            if (duplicate) {
                return { error: jsonResponse({ error: "shop_name_taken", message: "商铺名称已被使用，请拒绝后让对方换名" }, 409, cors) };
            }
            const shop = {
                id: `shop_${randomCode(10)}`,
                ownerLogin: application.login,
                applicationId: application.id,
                name: application.name,
                description: application.description,
                createdAt: Date.now()
            };
            shops.push(shop);
            application.status = "approved";
            application.shopId = shop.id;
            await env.ACCOUNTS_KV.put(SHOPS_KEY, JSON.stringify(shops));
        } else {
            application.status = "rejected";
        }

        await env.ACCOUNTS_KV.put(SHOP_APPLICATIONS_KEY, JSON.stringify(applications));
        return { application };
    });

    if (result.error) return result.error;
    return jsonResponse({ ok: true, application: shopApplicationView(result.application, true) }, 200, cors);
}

/* ───────── 15.1.0：商家上架商品 Beta ───────── */

function merchantProductView(product, includePrivate) {
    const view = {
        id: product.id,
        name: product.name,
        description: product.description,
        price: product.price,
        stock: product.stock,
        category: product.category,
        image: product.image || "",
        shopName: product.shopName,
        manufacturer: product.shopName
    };
    if (includePrivate) {
        view.shopId = product.shopId;
        view.status = product.status;
        view.createdAt = product.createdAt;
        view.reviewedAt = product.reviewedAt || 0;
        view.reviewNote = product.reviewNote || "";
    }
    return view;
}

async function readMerchantProductList(env) {
    const value = await env.ACCOUNTS_KV.get(MERCHANT_PRODUCTS_KEY, "json");
    return Array.isArray(value) ? value.filter((item) => item && item.id && item.ownerLogin) : [];
}

function merchantImage(value) {
    const image = String(value || "").trim().slice(0, 500);
    if (!image) return "";
    return /^https?:\/\//i.test(image) || image.startsWith("images/") ? image : "";
}

async function handleMerchantProducts(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) return session.error;
    if (!hasKv(env)) {
        return jsonResponse({ error: "unavailable", message: "商家服务暂不可用" }, 503, cors);
    }
    const login = session.payload.sub;
    const shops = await readApprovedShopList(env);
    const shop = shops.find((item) => item.ownerLogin === login);
    if (!shop) {
        return jsonResponse({ error: "not_a_shop", message: "只有审核通过的认证商铺才能上架商品" }, 403, cors);
    }

    if (request.method === "GET") {
        const products = (await readMerchantProductList(env))
            .filter((item) => item.ownerLogin === login)
            .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
        return jsonResponse({
            ok: true,
            shop: { id: shop.id, name: shop.name, description: shop.description },
            products: products.map((item) => merchantProductView(item, true))
        }, 200, cors);
    }

    if (request.method !== "POST") {
        return jsonResponse({ error: "method_not_allowed", message: "不支持的方法" }, 405, cors);
    }

    const body = plainObject(await readJsonBody(request));
    const name = String(body.name || "").trim();
    const description = String(body.description || "").trim();
    const category = String(body.category || "").trim();
    const price = fromCents(toCents(body.price));
    const stock = Math.floor(Number(body.stock));
    const image = merchantImage(body.image);
    if (name.length < 2 || name.length > MERCHANT_PRODUCT_NAME_MAX || /[\u0000-\u001f]/.test(name)) {
        return jsonResponse({ error: "bad_request", message: `商品名称需要 2–${MERCHANT_PRODUCT_NAME_MAX} 个字符` }, 400, cors);
    }
    if (description.length < 5 || description.length > MERCHANT_PRODUCT_DESCRIPTION_MAX) {
        return jsonResponse({ error: "bad_request", message: `商品简介需要 5–${MERCHANT_PRODUCT_DESCRIPTION_MAX} 个字符` }, 400, cors);
    }
    if (category.length < 2 || category.length > MERCHANT_PRODUCT_CATEGORY_MAX || /[\u0000-\u001f]/.test(category)) {
        return jsonResponse({ error: "bad_request", message: `分类需要 2–${MERCHANT_PRODUCT_CATEGORY_MAX} 个字符` }, 400, cors);
    }
    if (toCents(price) === null || toCents(price) <= 0 || toCents(price) > MAX_TRADE_CENTS) {
        return jsonResponse({ error: "bad_request", message: "价格不合法" }, 400, cors);
    }
    if (!Number.isFinite(stock) || stock < 0 || stock > 9999) {
        return jsonResponse({ error: "bad_request", message: "库存必须是 0–9999 的整数" }, 400, cors);
    }

    const result = await withStoreLock(async () => {
        const products = await readMerchantProductList(env);
        if (products.length >= MERCHANT_PRODUCT_MAX) {
            return { error: jsonResponse({ error: "too_many_products", message: "商家商品数量已满" }, 413, cors) };
        }
        const product = {
            id: `mp_${randomCode(10)}`,
            shopId: shop.id,
            shopName: shop.name,
            ownerLogin: login,
            name,
            description,
            price,
            stock,
            category,
            image,
            status: "pending",
            createdAt: Date.now(),
            reviewedAt: 0,
            reviewedBy: "",
            reviewNote: ""
        };
        products.push(product);
        await env.ACCOUNTS_KV.put(MERCHANT_PRODUCTS_KEY, JSON.stringify(products));
        return { product };
    });
    if (result.error) return result.error;
    return jsonResponse({ ok: true, product: merchantProductView(result.product, true) }, 201, cors);
}

async function handleMerchantProductDelete(request, env, cors, id) {
    const session = await requireSession(request, env, cors);
    if (session.error) return session.error;
    if (!hasKv(env)) {
        return jsonResponse({ error: "unavailable", message: "商家服务暂不可用" }, 503, cors);
    }
    const result = await withStoreLock(async () => {
        const products = await readMerchantProductList(env);
        const product = products.find((item) => item.id === id && item.ownerLogin === session.payload.sub);
        if (!product) {
            return { error: jsonResponse({ error: "not_found", message: "商品不存在" }, 404, cors) };
        }
        await env.ACCOUNTS_KV.put(MERCHANT_PRODUCTS_KEY, JSON.stringify(products.filter((item) => item.id !== id)));
        shopCache.items = null;
        return { removed: id };
    });
    if (result.error) return result.error;
    return jsonResponse({ ok: true, removed: result.removed }, 200, cors);
}

async function handlePublicMerchantProducts(request, env, cors) {
    if (!hasKv(env)) {
        return jsonResponse({ ok: true, products: [] }, 200, cors);
    }
    const products = (await readMerchantProductList(env))
        .filter((item) => item.status === "approved")
        .sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
    return jsonResponse({ ok: true, products: products.map((item) => merchantProductView(item, false)) }, 200, cors);
}

async function handleAdminMerchantProducts(request, env, cors) {
    const session = await requireAdmin(request, env, cors);
    if (session.error) return session.error;
    if (!hasKv(env)) {
        return jsonResponse({ ok: true, products: [] }, 200, cors);
    }
    const products = (await readMerchantProductList(env))
        .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
    return jsonResponse({
        ok: true,
        products: products.map((item) => ({
            ...merchantProductView(item, true),
            ownerLogin: item.ownerLogin
        }))
    }, 200, cors);
}

async function handleAdminMerchantReview(request, env, cors, id) {
    const session = await requireAdmin(request, env, cors);
    if (session.error) return session.error;
    if (!hasKv(env)) {
        return jsonResponse({ error: "unavailable", message: "商家服务暂不可用" }, 503, cors);
    }
    const body = plainObject(await readJsonBody(request));
    const action = String(body.action || "").trim();
    const note = String(body.note || "").trim().slice(0, 300);
    if (action !== "approve" && action !== "reject") {
        return jsonResponse({ error: "bad_request", message: "action 必须是 approve 或 reject" }, 400, cors);
    }
    const result = await withStoreLock(async () => {
        const products = await readMerchantProductList(env);
        const product = products.find((item) => item.id === id);
        if (!product) {
            return { error: jsonResponse({ error: "not_found", message: "商家商品不存在" }, 404, cors) };
        }
        if (product.status !== "pending") {
            return { error: jsonResponse({ error: "already_reviewed", message: "该商品已经审核过" }, 409, cors) };
        }
        product.status = action === "approve" ? "approved" : "rejected";
        product.reviewedAt = Date.now();
        product.reviewedBy = adminLogin(env);
        product.reviewNote = note;
        await env.ACCOUNTS_KV.put(MERCHANT_PRODUCTS_KEY, JSON.stringify(products));
        shopCache.items = null;
        return { product };
    });
    if (result.error) return result.error;
    return jsonResponse({ ok: true, product: merchantProductView(result.product, true) }, 200, cors);
}

async function handleLoginLocation(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }

    if (throttled(writeAttempts, clientIp(request), WRITE_WINDOW_MS, WRITE_MAX_ATTEMPTS)) {
        return jsonResponse({ error: "too_many_requests", message: "操作过于频繁，请稍后再试" }, 429, cors);
    }

    const login = session.payload.sub;
    const body = plainObject(await readJsonBody(request));
    const { entry, accounts } = await recordLoginLocation(env, login, request, body);

    return jsonResponse({
        ok: true,
        login,
        entry,
        account: selfAccount(accounts[login])
    }, 200, cors);
}

function adminLogin(env) {
    return String(env.ADMIN_ACCOUNT || DEFAULT_ADMIN_ACCOUNT).trim() || DEFAULT_ADMIN_ACCOUNT;
}

/* 1.2.0：管理员登录名是权限的唯一依据，绝不允许被别人注册/改名占用 */
function isReservedLogin(login, env) {
    return String(login || "").trim().toLowerCase() === adminLogin(env).toLowerCase();
}

async function requireAdmin(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session;
    }

    if (session.payload.sub !== adminLogin(env)) {
        return { error: jsonResponse({ error: "forbidden", message: "只有站主可以管理账户" }, 403, cors) };
    }

    return session;
}

async function appendAdminLog(env, actor, action, target, detail) {
    if (!hasKv(env)) {
        return;
    }

    try {
        const stored = await env.ACCOUNTS_KV.get(ADMIN_LOG_KEY, "json");
        const list = Array.isArray(stored) ? stored : [];
        list.push({
            time: shanghaiTimestamp(),
            actor,
            action,
            target: String(target || ""),
            detail: String(detail || "").slice(0, 200)
        });
        await env.ACCOUNTS_KV.put(ADMIN_LOG_KEY, JSON.stringify(list.slice(-ADMIN_LOG_LIMIT)));
    } catch (error) {
        /* 审计日志失败不影响操作 */
    }
}

function validatePasswordValue(password) {
    if (password.length < MIN_PASSWORD_LENGTH) {
        throw new HttpError(400, "bad_request", `密码至少 ${MIN_PASSWORD_LENGTH} 个字符`);
    }
    if (password.length > 128) {
        throw new HttpError(400, "bad_request", "密码最长 128 个字符");
    }
    return password;
}

function validateMoneyValue(value) {
    const cents = moneyCentsExact(value);

    if (cents === null || cents < 0n) {
        throw new HttpError(400, "bad_request", "money 必须是不小于 0 的数字，最多两位小数");
    }

    return centsExactText(cents);
}

async function handleAdminList(request, env, cors) {
    const session = await requireAdmin(request, env, cors);
    if (session.error) {
        return session.error;
    }

    const accounts = await loadAccounts(env);
    const output = {};

    for (const [login, account] of Object.entries(accounts)) {
        output[login] = await fullAccount(account, env);
    }

    return jsonResponse({
        ok: true,
        admin: adminLogin(env),
        count: Object.keys(output).length,
        storage: hasKv(env) ? "kv" : "github",
        accounts: output
    }, 200, cors);
}

async function handleAdminCreate(request, env, cors) {
    const session = await requireAdmin(request, env, cors);
    if (session.error) {
        return session.error;
    }

    if (throttled(adminAttempts, clientIp(request), WRITE_WINDOW_MS, WRITE_MAX_ATTEMPTS)) {
        return jsonResponse({ error: "too_many_requests", message: "操作过于频繁，请稍后再试" }, 429, cors);
    }

    const body = plainObject(await readJsonBody(request));
    const login = String(body.login ?? "").trim();
    const password = String(body.password ?? "");
    const username = String(body.username ?? "").trim() || login;
    let money = "0.00";

    if (!LOGIN_NAME_PATTERN.test(login)) {
        return jsonResponse({ error: "bad_request", message: "登录账户名需要 2-20 个字符，且不能包含空格" }, 400, cors);
    }
    if (username.length > MAX_USERNAME_LENGTH) {
        return jsonResponse({ error: "bad_request", message: `显示名称最长 ${MAX_USERNAME_LENGTH} 个字符` }, 400, cors);
    }

    try {
        validatePasswordValue(password);
        if (body.money !== undefined && body.money !== null && String(body.money).trim() !== "") {
            money = validateMoneyValue(body.money);
        }
    } catch (error) {
        return jsonResponse({ error: error.code, message: error.message }, error.status, cors);
    }

    const hashedPassword = await hashPassword(password);
    const sealedPassword = await sealPassword(env, password);
    const accounts = await commitAccounts(env, (data) => {
        if (data[login]) {
            throw new HttpError(409, "account_exists", `账户名称 ${login} 已被占用`);
        }
        if (isReservedLogin(login, env)) {
            throw new HttpError(409, "account_reserved", `账户名称 ${login} 是保留名称，不能用于新建账户`);
        }
        if (Object.keys(data).length >= MAX_ACCOUNTS) {
            throw new HttpError(403, "forbidden", `账户数量已达上限（${MAX_ACCOUNTS}）`);
        }

        data[login] = { username, password: hashedPassword, money, trades: [] };
        if (sealedPassword) {
            data[login].passwordSealed = sealedPassword;
        }
        return `管理员创建账户：${login}`;
    });

    await appendAdminLog(env, session.payload.sub, "create", login, `money=${money}`);

    return jsonResponse({
        ok: true,
        login,
        account: await fullAccount(accounts[login], env),
        accounts: await fullAccountMap(accounts, env)
    }, 201, cors);
}

async function handleAdminUpdate(request, env, cors, login) {
    const session = await requireAdmin(request, env, cors);
    if (session.error) {
        return session.error;
    }

    if (throttled(adminAttempts, clientIp(request), WRITE_WINDOW_MS, WRITE_MAX_ATTEMPTS)) {
        return jsonResponse({ error: "too_many_requests", message: "操作过于频繁，请稍后再试" }, 429, cors);
    }

    const body = plainObject(await readJsonBody(request));
    const changes = [];
    const sealedPassword = body.password !== undefined ? await sealPassword(env, String(body.password)) : null;

    if (body.username !== undefined) {
        const username = String(body.username).trim();
        if (username.length < 2 || username.length > MAX_USERNAME_LENGTH) {
            return jsonResponse({ error: "bad_request", message: `用户名需要 2-${MAX_USERNAME_LENGTH} 个字符` }, 400, cors);
        }
    }
    if (body.password !== undefined) {
        try {
            validatePasswordValue(String(body.password));
        } catch (error) {
            return jsonResponse({ error: error.code, message: error.message }, error.status, cors);
        }
    }
    if (body.money !== undefined) {
        try {
            validateMoneyValue(body.money);
        } catch (error) {
            return jsonResponse({ error: error.code, message: error.message }, error.status, cors);
        }
    }

    const accounts = await commitAccounts(env, async (data) => {
        const account = data[login];

        if (!account) {
            throw new HttpError(404, "not_found", `账户 ${login} 不存在`);
        }

        if (body.username !== undefined) {
            account.username = String(body.username).trim();
            changes.push(`username=${account.username}`);
        }
        if (body.password !== undefined) {
            account.password = await hashPassword(String(body.password));
            if (sealedPassword) {
                account.passwordSealed = sealedPassword;
            } else {
                delete account.passwordSealed;
            }
            changes.push("password=***");
        }
        if (body.money !== undefined) {
            account.money = validateMoneyValue(body.money);
            changes.push(`money=${account.money}`);
        }

        if (changes.length === 0) {
            throw new HttpError(400, "bad_request", "没有需要修改的字段（username / password / money）");
        }

        return `管理员修改账户：${login}（${changes.join(", ")}）`;
    });

    await appendAdminLog(env, session.payload.sub, "update", login, changes.join(", "));

    return jsonResponse({
        ok: true,
        login,
        changes,
        account: await fullAccount(accounts[login], env),
        accounts: await fullAccountMap(accounts, env)
    }, 200, cors);
}

async function handleAdminTrade(request, env, cors, login) {
    const session = await requireAdmin(request, env, cors);
    if (session.error) {
        return session.error;
    }

    if (throttled(adminAttempts, clientIp(request), WRITE_WINDOW_MS, WRITE_MAX_ATTEMPTS)) {
        return jsonResponse({ error: "too_many_requests", message: "操作过于频繁，请稍后再试" }, 429, cors);
    }

    const body = plainObject(await readJsonBody(request));
    const mode = body.type === "auto" ? "auto" : body.type === "income" ? "income" : body.type === "expense" ? "expense" : "";
    if (!mode) {
        return jsonResponse({ error: "bad_request", message: "type 必须是 auto（自动）、income（收款）或 expense（付款）" }, 400, cors);
    }

    const entered = moneyCentsExact(body.amount);
    const limit = 100000000000000000000n;
    if (mode === "auto") {
        if (entered === null || entered < 0n || entered > limit) {
            return jsonResponse({ error: "bad_request", message: "调整后的余额必须是不小于 0、最多两位小数的数字" }, 400, cors);
        }
    } else if (entered === null || entered <= 0n || entered > limit) {
        return jsonResponse({ error: "bad_request", message: "金额必须是大于 0、最多两位小数的数字" }, 400, cors);
    }

    const applyMoney = mode === "auto" ? true : body.applyMoney !== false;
    const description = String(body.description || "").trim().slice(0, MAX_DESCRIPTION_LENGTH);
    let trade = null;
    let tradeType = mode === "expense" ? "expense" : "income";
    let tradeAmount = mode === "auto" ? 0n : entered;
    let beforeMoney = "";

    const accounts = await commitAccounts(env, async (data) => {
        const account = data[login];
        if (!account) {
            throw new HttpError(404, "not_found", `账户 ${login} 不存在`);
        }

        beforeMoney = String(account.money == null ? "0.00" : account.money);
        if (mode === "auto") {
            const current = moneyCentsExact(account.money) ?? 0n;
            const delta = entered - current;
            if (delta === 0n) {
                throw new HttpError(400, "no_change", "调整后的余额与当前余额相同，不需要记录");
            }
            tradeType = delta > 0n ? "income" : "expense";
            tradeAmount = delta > 0n ? delta : -delta;
            account.money = centsExactText(entered);
        } else if (applyMoney) {
            if (mode === "expense") {
                const balance = moneyCentsExact(account.money);
                if (balance === null || balance < entered) {
                    throw new HttpError(400, "insufficient_funds", `余额不足，当前余额 ${account.money} VTX`);
                }
                account.money = addMoney(account.money, -entered);
            } else {
                account.money = addMoney(account.money, entered);
            }
        }

        const name = String(account.username || login);
        const amountText = centsExactText(tradeAmount);
        trade = pushTrade(account, {
            name: tradeType === "income" ? "收款" : "付款",
            description: description || (mode === "auto"
                ? `管理员将余额调整为 ${centsExactText(entered)}`
                : (tradeType === "income" ? "管理员记录的收款" : "管理员记录的付款")),
            price: `${tradeType === "income" ? "+" : "-"}${amountText}`,
            time: shanghaiTimestamp(),
            from: tradeType === "income" ? "管理员" : name,
            to: tradeType === "income" ? name : "管理员"
        });

        if (mode === "auto") {
            return `管理员调整余额：${login} ${beforeMoney} → ${account.money}（${tradeType === "income" ? "+" : "-"}${amountText}）`;
        }
        return `管理员${applyMoney ? (tradeType === "income" ? "收款" : "付款") : "记录"}：${login} ${tradeType === "income" ? "+" : "-"}${amountText}`;
    });

    const finalMoney = accounts[login] ? accounts[login].money : "";
    await appendAdminLog(
        env,
        session.payload.sub,
        "trade",
        login,
        mode === "auto"
            ? `自动调整余额 ${beforeMoney} → ${finalMoney}（${tradeType === "income" ? "+" : "-"}${centsExactText(tradeAmount)}）${description ? ` · ${description}` : ""}`
            : `${tradeType === "income" ? "收款" : "付款"} ${centsExactText(tradeAmount)} VTX · ${applyMoney ? "已调整余额" : "仅记录"}${description ? ` · ${description}` : ""}`
    );

    return jsonResponse({
        ok: true,
        login,
        trade,
        applied: applyMoney,
        type: tradeType,
        previousMoney: beforeMoney,
        account: await fullAccount(accounts[login], env),
        accounts: await fullAccountMap(accounts, env)
    }, 200, cors);
}

async function handleAdminDelete(request, env, cors, login) {
    const session = await requireAdmin(request, env, cors);
    if (session.error) {
        return session.error;
    }

    if (throttled(adminAttempts, clientIp(request), WRITE_WINDOW_MS, WRITE_MAX_ATTEMPTS)) {
        return jsonResponse({ error: "too_many_requests", message: "操作过于频繁，请稍后再试" }, 429, cors);
    }

    if (login === adminLogin(env)) {
        return jsonResponse({ error: "forbidden", message: "不能删除站主自己的账户" }, 403, cors);
    }

    const accounts = await commitAccounts(env, (data) => {
        if (!data[login]) {
            throw new HttpError(404, "not_found", `账户 ${login} 不存在`);
        }

        delete data[login];
        return `管理员删除账户：${login}`;
    });

    await appendAdminLog(env, session.payload.sub, "delete", login, "");

    return jsonResponse({
        ok: true,
        removed: login,
        accounts: await fullAccountMap(accounts, env)
    }, 200, cors);
}

async function handleAdminLog(request, env, cors) {
    const session = await requireAdmin(request, env, cors);
    if (session.error) {
        return session.error;
    }

    if (!hasKv(env)) {
        return jsonResponse({ ok: true, storage: "github", entries: [] }, 200, cors);
    }

    const stored = await env.ACCOUNTS_KV.get(ADMIN_LOG_KEY, "json");
    const entries = Array.isArray(stored) ? stored.slice(-ADMIN_LOG_LIMIT).reverse() : [];

    return jsonResponse({ ok: true, storage: "kv", entries }, 200, cors);
}

/* ───────────────────────────── 2.1.0 礼品兑换码 ───────────────────────────── */

function normalizeGiftCode(value) {
    const raw = String(value ?? "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (raw.length !== GIFT_CODE_LENGTH) {
        return "";
    }
    const chunks = [];
    for (let index = 0; index < raw.length; index += GIFT_CODE_GROUP_LENGTH) {
        chunks.push(raw.slice(index, index + GIFT_CODE_GROUP_LENGTH));
    }
    return chunks.join("-");
}

function randomGiftCode() {
    const bytes = new Uint8Array(GIFT_CODE_LENGTH);
    crypto.getRandomValues(bytes);
    const chars = Array.from(bytes, (byte) => GIFT_CODE_ALPHABET[byte % GIFT_CODE_ALPHABET.length]);
    return normalizeGiftCode(chars.join(""));
}

function giftExpiry(value) {
    if (value === undefined || value === null || value === "") {
        return 0;
    }
    const parsed = typeof value === "number" ? value : Date.parse(String(value));
    return Number.isFinite(parsed) ? Math.floor(parsed) : NaN;
}

function giftStatus(record, now = Date.now()) {
    if (Number(record.usedAt) > 0) {
        return "used";
    }
    if (record.status === "disabled") {
        return "disabled";
    }
    if (Number(record.expiresAt) > 0 && Number(record.expiresAt) <= now) {
        return "expired";
    }
    return "active";
}

function giftCodeView(record) {
    const gift = record && record.gift ? record.gift : {};
    const type = ["vtx", "membership", "xos", "item"].includes(gift.type) ? gift.type : "item";
    return {
        code: record.code,
        gift: {
            name: gift.name || "",
            type,
            amount: type === "vtx" ? fromCents(Number(gift.amountCents) || 0) : "",
            description: gift.description || "",
            membershipTier: type === "membership" ? String(gift.membershipTier || "") : "",
            membershipDays: type === "membership" ? Math.max(1, Number(gift.membershipDays) || 30) : 0,
            xosProduct: type === "xos" ? (gift.xosProduct || null) : null
        },
        status: giftStatus(record),
        createdAt: Number(record.createdAt) || 0,
        createdBy: record.createdBy || "",
        expiresAt: Number(record.expiresAt) || 0,
        usedAt: Number(record.usedAt) || 0,
        usedBy: record.usedBy || "",
        usedByName: record.usedByName || ""
    };
}

async function readGiftCodes(env) {
    const stored = await env.ACCOUNTS_KV.get(GIFT_CODES_KEY, "json");
    return stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
}

async function writeGiftCodes(env, codes) {
    await env.ACCOUNTS_KV.put(GIFT_CODES_KEY, JSON.stringify(codes));
}

async function handleAdminGiftList(request, env, cors) {
    const session = await requireAdmin(request, env, cors);
    if (session.error) {
        return session.error;
    }
    if (!hasKv(env)) {
        return jsonResponse({ error: "storage_unavailable", message: "礼品兑换码需要 Workers KV" }, 503, cors);
    }
    const codes = await readGiftCodes(env);
    const list = Object.values(codes)
        .filter((record) => record && record.code)
        .map(giftCodeView)
        .sort((left, right) => right.createdAt - left.createdAt);
    return jsonResponse({ ok: true, count: list.length, codes: list.slice(0, 500) }, 200, cors);
}

async function handleAdminGiftCreate(request, env, cors) {
    const session = await requireAdmin(request, env, cors);
    if (session.error) {
        return session.error;
    }
    if (throttled(adminAttempts, clientIp(request), WRITE_WINDOW_MS, WRITE_MAX_ATTEMPTS)) {
        return jsonResponse({ error: "too_many_requests", message: "操作过于频繁，请稍后再试" }, 429, cors);
    }
    if (!hasKv(env)) {
        return jsonResponse({ error: "storage_unavailable", message: "礼品兑换码需要 Workers KV" }, 503, cors);
    }

    const body = plainObject(await readJsonBody(request));
    const type = String(body.type || "vtx").trim().toLowerCase();
    if (!["vtx", "membership", "xos", "item"].includes(type)) {
        return jsonResponse({ error: "bad_request", message: "礼品类型只能是 vtx / membership / xos / item" }, 400, cors);
    }
    const amountCents = type === "vtx" ? toCents(body.amount) : 0;
    if (type === "vtx" && (amountCents === null || amountCents <= 0 || amountCents > MAX_TRADE_CENTS)) {
        return jsonResponse({ error: "bad_request", message: `VTX 礼品金额需要大于 0，且不超过 ${fromCents(MAX_TRADE_CENTS)}` }, 400, cors);
    }
    const membershipTierId = type === "membership" ? String(body.membershipTier || "").toLowerCase() : "";
    if (type === "membership" && !MEMBERSHIP_TIERS[membershipTierId]) {
        return jsonResponse({ error: "bad_request", message: "会员礼品档位必须是 xsuper / xplus / xpro" }, 400, cors);
    }
    const membershipDays = type === "membership" ? Math.max(1, Math.min(3650, Number(body.membershipDays) || 30)) : 0;
    const xosProduct = type === "xos" ? {
        id: String(body.xosProductId || body.productId || "").trim().slice(0, 80),
        name: String(body.xosProductName || body.productName || "XOS 礼品").trim().slice(0, 120),
        edition: String(body.xosEdition || "").trim().slice(0, 40),
        generation: Number(body.xosGeneration) || 7
    } : null;
    if (type === "xos" && !xosProduct.id) {
        return jsonResponse({ error: "bad_request", message: "XOS 礼品需要填写商品 ID" }, 400, cors);
    }

    let name = String(body.name ?? "").trim().slice(0, GIFT_NAME_MAX);
    if (!name) {
        if (type === "vtx") name = `${fromCents(amountCents)} VTX 礼品`;
        else if (type === "membership") name = `${MEMBERSHIP_TIERS[membershipTierId].name} 会员 ${membershipDays} 天`;
        else if (type === "xos") name = xosProduct.name;
        else return jsonResponse({ error: "bad_request", message: "请填写礼品名称" }, 400, cors);
    }
    const description = String(body.description ?? "").trim().slice(0, GIFT_DESCRIPTION_MAX);
    const count = Math.floor(Number(body.count ?? 1));
    if (!Number.isFinite(count) || count < 1 || count > GIFT_MAX_CREATE_COUNT) {
        return jsonResponse({ error: "bad_request", message: `一次最多生成 ${GIFT_MAX_CREATE_COUNT} 个兑换码` }, 400, cors);
    }
    const expiresAt = giftExpiry(body.expiresAt);
    if (Number.isNaN(expiresAt)) {
        return jsonResponse({ error: "bad_request", message: "有效期格式不正确" }, 400, cors);
    }
    if (expiresAt > 0 && expiresAt <= Date.now()) {
        return jsonResponse({ error: "bad_request", message: "有效期必须晚于当前时间" }, 400, cors);
    }

    let manualCode = "";
    if (body.code !== undefined && body.code !== null && String(body.code).trim() !== "") {
        manualCode = normalizeGiftCode(body.code);
        if (!manualCode) {
            return jsonResponse({ error: "bad_code", message: "兑换码格式应类似 ABCDE-12345-ABCDE-67890" }, 400, cors);
        }
        if (count !== 1) {
            return jsonResponse({ error: "bad_request", message: "指定兑换码时只能生成 1 个" }, 400, cors);
        }
    }

    const created = [];
    const createdAt = Date.now();
    await commitAccounts(env, async () => {
        const codes = await readGiftCodes(env);
        for (let index = 0; index < count; index += 1) {
            let code = manualCode;
            if (!code) {
                for (let attempt = 0; attempt < 100; attempt += 1) {
                    const candidate = randomGiftCode();
                    if (!codes[candidate] && !created.some((record) => record.code === candidate)) {
                        code = candidate;
                        break;
                    }
                }
            }
            if (!code) {
                throw new HttpError(500, "code_exhausted", "生成兑换码失败，请重试");
            }
            if (codes[code]) {
                throw new HttpError(409, "code_exists", "兑换码已存在，请换一个");
            }
            const record = {
                code,
                gift: {
                    name,
                    type,
                    amountCents: type === "vtx" ? amountCents : 0,
                    description,
                    membershipTier: membershipTierId,
                    membershipDays: type === "membership" ? membershipDays : 0,
                    xosProduct: type === "xos" ? xosProduct : null
                },
                status: "active",
                createdAt,
                createdBy: session.payload.sub,
                expiresAt,
                usedAt: 0,
                usedBy: "",
                usedByName: ""
            };
            codes[code] = record;
            created.push(record);
        }
        await writeGiftCodes(env, codes);
        return `创建礼品兑换码：${created.map((record) => record.code).join(", ")}`;
    });

    await appendAdminLog(env, session.payload.sub, "gift_create", created.map((record) => record.code).join(","), `type=${type}; count=${created.length}`);
    return jsonResponse({ ok: true, count: created.length, codes: created.map(giftCodeView) }, 201, cors);
}

async function handleAdminGiftUpdate(request, env, cors, rawCode) {
    const session = await requireAdmin(request, env, cors);
    if (session.error) {
        return session.error;
    }
    if (!hasKv(env)) {
        return jsonResponse({ error: "storage_unavailable", message: "礼品兑换码需要 Workers KV" }, 503, cors);
    }
    const code = normalizeGiftCode(rawCode);
    if (!code) {
        return jsonResponse({ error: "bad_code", message: "兑换码格式不正确" }, 400, cors);
    }
    const body = plainObject(await readJsonBody(request));
    const status = String(body.status || "").trim();
    if (status !== "active" && status !== "disabled") {
        return jsonResponse({ error: "bad_request", message: "status 只能是 active 或 disabled" }, 400, cors);
    }

    let updated = null;
    await commitAccounts(env, async () => {
        const codes = await readGiftCodes(env);
        const record = codes[code];
        if (!record) {
            throw new HttpError(404, "not_found", "兑换码不存在");
        }
        if (Number(record.usedAt) > 0) {
            throw new HttpError(400, "gift_used", "已使用的兑换码不能修改");
        }
        record.status = status;
        updated = record;
        await writeGiftCodes(env, codes);
        return `礼品兑换码 ${code} → ${status}`;
    });

    await appendAdminLog(env, session.payload.sub, "gift_update", code, `status=${status}`);
    return jsonResponse({ ok: true, code: giftCodeView(updated) }, 200, cors);
}

async function handleAdminGiftDelete(request, env, cors, rawCode) {
    const session = await requireAdmin(request, env, cors);
    if (session.error) {
        return session.error;
    }
    if (!hasKv(env)) {
        return jsonResponse({ error: "storage_unavailable", message: "礼品兑换码需要 Workers KV" }, 503, cors);
    }
    const code = normalizeGiftCode(rawCode);
    if (!code) {
        return jsonResponse({ error: "bad_code", message: "兑换码格式不正确" }, 400, cors);
    }

    await commitAccounts(env, async () => {
        const codes = await readGiftCodes(env);
        const record = codes[code];
        if (!record) {
            throw new HttpError(404, "not_found", "兑换码不存在");
        }
        if (Number(record.usedAt) > 0) {
            throw new HttpError(400, "gift_used", "已使用的兑换码不能删除");
        }
        delete codes[code];
        await writeGiftCodes(env, codes);
        return `删除礼品兑换码：${code}`;
    });

    await appendAdminLog(env, session.payload.sub, "gift_delete", code, "");
    return jsonResponse({ ok: true, removed: code }, 200, cors);
}

async function handleMembership(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) return session.error;
    const login = session.payload.sub;
    if (request.method === "GET") {
        const accounts = await loadAccounts(env);
        return jsonResponse({ ok: true, membership: membershipView(accounts[login]) }, 200, cors);
    }
    const body = plainObject(await readJsonBody(request));
    const tierId = String(body.tier || "").toLowerCase();
    const tier = MEMBERSHIP_TIERS[tierId];
    if (!tier) return jsonResponse({ error: "bad_request", message: "会员档位必须是 xsuper / xplus / xpro" }, 400, cors);
    if (!canWrite(env)) return jsonResponse({ error: "write_unavailable", message: "服务端未配置写入存储" }, 503, cors);
    let account = null;
    const accounts = await commitAccounts(env, async (data) => {
        const current = requireOwnAccount(data, login);
        await checkPassword(current, String(body.password || ""));
        const balance = toCents(current.money) ?? 0;
        if (balance < tier.priceCents) throw new HttpError(400, "insufficient_funds", `余额不足，${tier.name} 需要 ${tier.price} VTX`);
        current.money = addMoney(current.money, -tier.priceCents);
        grantMembership(current, tier.id, tier.days);
        pushTrade(current, {
            name: "XRing 会员",
            description: `${tier.name} 会员 30 天`,
            price: `-${tier.price}`,
            time: shanghaiTimestamp(),
            from: current.username || login,
            to: "XRing"
        });
        account = current;
        return `开通会员：${tier.name}`;
    });
    return jsonResponse({ ok: true, membership: membershipView(account), account: selfAccount(accounts[login]) }, 200, cors);
}
async function handleGiftRedeem(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    if (!hasKv(env)) {
        return jsonResponse({ error: "storage_unavailable", message: "礼品兑换码需要 Workers KV" }, 503, cors);
    }
    if (throttled(giftRedeemAttempts, clientIp(request), GIFT_REDEEM_WINDOW_MS, GIFT_REDEEM_MAX_ATTEMPTS)) {
        return jsonResponse({ error: "too_many_requests", message: "兑换尝试过于频繁，请稍后再试" }, 429, cors);
    }

    const login = session.payload.sub;
    const body = plainObject(await readJsonBody(request));
    const code = normalizeGiftCode(body.code);
    if (!code) {
        return jsonResponse({ error: "bad_code", message: "兑换码格式应类似 ABCDE-12345-ABCDE-67890" }, 400, cors);
    }

    let gift = null;
    let trade = null;
    let message = "";

    const accounts = await commitAccounts(env, async (data) => {
        const account = requireOwnAccount(data, login);
        const codes = await readGiftCodes(env);
        const record = codes[code];
        if (!record) {
            throw new HttpError(404, "not_found", "兑换码不存在");
        }
        if (Number(record.usedAt) > 0) {
            throw new HttpError(400, "gift_used", "该兑换码已被使用");
        }
        if (record.status === "disabled") {
            throw new HttpError(400, "gift_disabled", "该兑换码已停用");
        }
        if (Number(record.expiresAt) > 0 && Number(record.expiresAt) <= Date.now()) {
            throw new HttpError(400, "gift_expired", "该兑换码已过期");
        }

        const info = record.gift && typeof record.gift === "object" ? record.gift : {};
        const type = ["vtx", "membership", "xos", "item"].includes(info.type) ? info.type : "item";
        const amountCents = type === "vtx" ? Number(info.amountCents) || 0 : 0;
        if (type === "vtx" && amountCents <= 0) {
            throw new HttpError(500, "gift_invalid", "礼品金额配置错误，请联系站主");
        }

        if (type === "vtx") {
            const balance = toCents(account.money) ?? 0;
            account.money = addMoney(account.money, amountCents);
        }
        if (type === "membership") {
            const tier = MEMBERSHIP_TIERS[info.membershipTier];
            if (!tier) throw new HttpError(500, "gift_invalid", "会员礼品档位配置错误");
            grantMembership(account, tier.id, Number(info.membershipDays) || 30);
        }
        if (type === "xos" && info.xosProduct && info.xosProduct.id) {
            const product = {
                id: info.xosProduct.id,
                name: info.xosProduct.name || "XOS 礼品",
                xosEdition: info.xosProduct.edition || "Home",
                xosGeneration: Number(info.xosProduct.generation) || 7,
                xosFormFactor: "desktop",
                virtual: true,
                type: "xos"
            };
            const devices = xosDevicesOf(account);
            devices.push(xosLicenseFromProduct(product, shanghaiTimestamp()));
            account.xosDevices = devices;
            account.xos = devices[devices.length - 1];
            account.xosDeviceId = account.xos.id;
        }
        trade = pushTrade(account, {
            name: "礼品兑换",
            description: info.description || `兑换 ${info.name || "礼品"}`,
            price: `+${fromCents(amountCents)}`,
            time: shanghaiTimestamp(),
            from: "礼品兑换",
            to: account.username || login
        });

        record.usedAt = Date.now();
        record.usedBy = login;
        record.usedByName = account.username || login;
        await writeGiftCodes(env, codes);

        gift = {
            name: info.name || "礼品",
            type,
            amount: type === "vtx" ? fromCents(amountCents) : "",
            description: info.description || ""
        };
        message = type === "vtx"
            ? `兑换成功：${gift.name}，已到账 ${gift.amount} VTX。`
            : `兑换成功：${gift.name}。请凭此记录到 XRingCR 相关门店领取。`;
        return `礼品兑换：${login} ← ${gift.name}`;
    });

    return jsonResponse({
        ok: true,
        code,
        gift,
        message,
        trade,
        account: selfAccount(accounts[login])
    }, 200, cors);
}

/* ───────────────────────────── 9.0 聊天室 ───────────────────────────── */

function chatEnabled(env) {
    return String(env.CHAT_ENABLED || "true") === "true";
}

function chatNotReady(cors) {
    return jsonResponse({
        error: "chat_not_ready",
        message: "版本9.0，我们聊天室见",
        version: CHAT_VERSION
    }, 503, cors);
}

function chatGuard(env, cors) {
    if (!hasKv(env)) {
        return jsonResponse({
            error: "chat_storage_unavailable",
            message: "聊天室需要绑定 ACCOUNTS_KV"
        }, 503, cors);
    }
    if (!chatEnabled(env)) {
        return chatNotReady(cors);
    }
    return null;
}

async function handleChatStatus(request, env, cors) {
    const rooms = await readPublicGroups(env);
    return jsonResponse({
        ok: true,
        version: CHAT_VERSION,
        status: chatEnabled(env) ? "ready" : "coming_soon",
        enabled: chatEnabled(env),
        storage: hasKv(env) ? "workers-kv" : "unavailable",
        realtime: env.CHAT && typeof env.CHAT.idFromName === "function" ? "websocket" : "polling",
        rooms: rooms.map((group) => ({ id: group.id, name: group.name, description: group.description })),
        features: [
            "friends", "direct", "groups", "group-admin", "announcement",
            "recall", "forward", "reply", "search", "mute-pin", "files-images", "expiring-media",
            "public-channel-admin", "group-dissolve", "uid", "group-number", "group-qr",
            "invite-code", "redpacket", "uno"
        ],
        mediaTtlSeconds: CHAT_MEDIA_TTL_SECONDS,
        message: chatEnabled(env) ? "聊天室已开放" : "版本9.0，我们聊天室见"
    }, 200, cors);
}

function chatUserKey(login) {
    return `chat:user:${login}`;
}

function chatConversationKey(id) {
    return `chat:conversation:${id}`;
}

function chatMessagesKey(id) {
    return `chat:messages:${id}`;
}

function chatRecordKey(id) {
    return `${CHAT_RECORD_PREFIX}${id}`;
}

function chatLocationKey(login) {
    return `${CHAT_LOCATION_PREFIX}${login}`;
}

function distanceKm(lat1, lng1, lat2, lng2) {
    const toRadians = (value) => (Number(value) * Math.PI) / 180;
    const earth = 6371;
    const dLat = toRadians(lat2 - lat1);
    const dLng = toRadians(lng2 - lng1);
    const a = Math.sin(dLat / 2) ** 2
        + Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(dLng / 2) ** 2;
    return earth * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function chatMediaKey(id) {
    return `chat:media:${id}`;
}

function chatMediaMetaKey(id) {
    return `chat:media-meta:${id}`;
}

function chatDirectKey(a, b) {
    const pair = [a, b].sort().map((item) => encodeURIComponent(item));
    return `chat:direct:${pair.join("|")}`;
}

function isPlatformAdmin(env, login) {
    return String(login) === adminLogin(env);
}

function defaultChatUser() {
    return { conversations: [], friends: [], blocked: [], incoming: [], outgoing: [] };
}

async function readChatUser(env, login) {
    const stored = plainObject(await env.ACCOUNTS_KV.get(chatUserKey(login), "json"));
    const record = { ...defaultChatUser(), ...stored };

    for (const key of ["conversations", "friends", "blocked", "incoming", "outgoing"]) {
        if (!Array.isArray(record[key])) {
            record[key] = [];
        }
    }

    record.conversations = record.conversations.filter((item) => item && typeof item === "object" && typeof item.id === "string");
    record.friends = record.friends.filter((item) => item && typeof item.login === "string");
    record.blocked = record.blocked.filter((item) => typeof item === "string");
    record.incoming = record.incoming.filter((item) => item && typeof item.id === "string");
    record.outgoing = record.outgoing.filter((item) => item && typeof item.id === "string");
    return record;
}

async function saveChatUser(env, login, record) {
    record.updatedAt = shanghaiTimestamp();
    await env.ACCOUNTS_KV.put(chatUserKey(login), JSON.stringify(record));
}

function chatEntry(record, id) {
    return record.conversations.find((item) => item.id === id) || null;
}

function ensurePublicSubscriptions(record, groups) {
    let changed = false;
    for (const group of groups || CHAT_PUBLIC_GROUPS) {
        if (!chatEntry(record, group.id)) {
            record.conversations.push({
                id: group.id,
                pinned: false,
                muted: false,
                joinedAt: shanghaiTimestamp(),
                lastRead: 0,
                clearedAt: 0,
                hidden: false
            });
            changed = true;
        }
    }
    return changed;
}

async function loadChatUser(env, login) {
    const record = await readChatUser(env, login);
    if (ensurePublicSubscriptions(record, await readPublicGroups(env))) {
        await saveChatUser(env, login, record);
    }
    return record;
}

async function ensureConversationEntry(env, login, id) {
    const record = await readChatUser(env, login);
    const entry = chatEntry(record, id);
    if (!entry) {
        record.conversations.push({
            id,
            pinned: false,
            muted: false,
            joinedAt: shanghaiTimestamp(),
            lastRead: 0,
            clearedAt: 0,
            hidden: false
        });
        await saveChatUser(env, login, record);
        return true;
    }
    if (entry.hidden) {
        entry.hidden = false;
        await saveChatUser(env, login, record);
    }
    return false;
}

async function readChatIndex(env) {
    const stored = await env.ACCOUNTS_KV.get(CHAT_INDEX_KEY, "json");
    return Array.isArray(stored) ? stored.filter((item) => typeof item === "string") : [];
}

async function saveChatIndex(env, index) {
    await env.ACCOUNTS_KV.put(CHAT_INDEX_KEY, JSON.stringify(index.slice(-CHAT_INDEX_LIMIT)));
}

async function addToChatIndex(env, id) {
    const index = await readChatIndex(env);
    if (!index.includes(id)) {
        index.push(id);
        await saveChatIndex(env, index);
    }
}

async function removeFromChatIndex(env, id) {
    const index = await readChatIndex(env);
    const kept = index.filter((item) => item !== id);
    if (kept.length !== index.length) {
        await saveChatIndex(env, kept);
    }
}

async function readConversation(env, id) {
    const conv = plainObject(await env.ACCOUNTS_KV.get(chatConversationKey(id), "json"));
    if (!conv.id) {
        return null;
    }
    if (!Array.isArray(conv.members)) {
        conv.members = [];
    }
    if (!Array.isArray(conv.admins)) {
        conv.admins = [];
    }
    if (!conv.aliases || typeof conv.aliases !== "object" || Array.isArray(conv.aliases)) {
        conv.aliases = {};
    }
    return conv;
}

async function saveConversation(env, conv) {
    await env.ACCOUNTS_KV.put(chatConversationKey(conv.id), JSON.stringify(conv));
}

async function readChatMessages(env, id) {
    const stored = await env.ACCOUNTS_KV.get(chatMessagesKey(id), "json");
    return Array.isArray(stored) ? stored.filter((item) => item && typeof item.id === "string") : [];
}

async function saveChatMessages(env, id, messages) {
    /* 1.7.3：单条消息放宽后，按字节预算保留最近的消息，避免 KV 单值超过 25 MB */
    const kept = [];
    let total = 0;
    for (let index = messages.length - 1; index >= 0 && kept.length < CHAT_MESSAGE_LIMIT; index -= 1) {
        const message = messages[index];
        const size = JSON.stringify(message).length + 1;
        if (kept.length && total + size > CHAT_MESSAGES_MAX_CHARS) {
            break;
        }
        kept.push(message);
        total += size;
    }
    kept.reverse();
    await env.ACCOUNTS_KV.put(chatMessagesKey(id), JSON.stringify(kept));
}

async function appendMessage(env, conv, message) {
    const messages = await readChatMessages(env, conv.id);
    messages.push(message);
    await saveChatMessages(env, conv.id, messages);
    conv.lastMessage = message;
    conv.updatedAt = message.time;
    return message;
}

async function appendSystemMessage(env, conv, text) {
    const at = Date.now();
    const message = {
        id: randomCode(9),
        conversation: conv.id,
        sender: "system",
        senderName: "系统",
        type: "system",
        system: true,
        text: String(text).slice(0, CHAT_SYSTEM_TEXT_MAX),
        at,
        time: shanghaiTimestamp(at)
    };
    await appendMessage(env, conv, message);
    return message;
}

async function ensurePublicGroups(env) {
    const index = await readChatIndex(env);
    const groups = await readPublicGroups(env);
    let changed = false;

    for (const group of groups) {
        const existing = await readConversation(env, group.id);
        if (!existing) {
            const now = shanghaiTimestamp();
            await saveConversation(env, {
                id: group.id,
                type: "group",
                name: group.name,
                description: group.description,
                public: true,
                owner: adminLogin(env),
                admins: [],
                members: [],
                aliases: {},
                announcement: null,
                createdAt: now,
                updatedAt: now,
                lastMessage: null
            });
            if (!index.includes(group.id)) {
                index.push(group.id);
            }
            changed = true;
            continue;
        }
        const renamed = existing.name !== group.name || existing.description !== group.description;
        if (renamed) {
            existing.name = group.name;
            existing.description = group.description;
            existing.public = true;
            await saveConversation(env, existing);
        }
    }

    if (changed) {
        await saveChatIndex(env, index);
    }
}

async function readPublicGroups(env) {
    const stored = await env.ACCOUNTS_KV.get(CHAT_PUBLIC_GROUPS_KEY, "json");
    if (Array.isArray(stored)) {
        return stored
            .filter((item) => item && CHAT_PUBLIC_ID_PATTERN.test(String(item.id || "")))
            .map((item) => ({
                id: String(item.id),
                name: String(item.name || item.id),
                description: String(item.description || ""),
                createdAt: item.createdAt || ""
            }));
    }
    return CHAT_PUBLIC_GROUPS.map((item) => ({ ...item, createdAt: "" }));
}

async function savePublicGroups(env, groups) {
    await env.ACCOUNTS_KV.put(CHAT_PUBLIC_GROUPS_KEY, JSON.stringify(groups));
}

function chatDisplayName(accounts, login) {
    const account = accounts && accounts[login];
    return String(account && account.username ? account.username : login);
}

function chatMemberAlias(conv, accounts, login) {
    const alias = conv && conv.aliases ? conv.aliases[login] : "";
    return String(alias || chatDisplayName(accounts, login));
}

function messagePreview(message) {
    if (!message) {
        return "";
    }
    if (message.recalled) {
        return "消息已撤回";
    }
    if (message.type === "image") {
        return "[图片]";
    }
    if (message.type === "file") {
        const media = message.media || {};
        if (isChatAudioType(media.type) || chatAudioMimeForName(media.name)) {
            return `[音乐] ${media.name || ""}`.trim();
        }
        return `[文件] ${media.name || ""}`.trim();
    }
    if (message.type === "redpacket" && message.packet) {
        return `[拼手速红包] ${fromCents(message.packet.totalCents)} 元 ${message.packet.note || ""}`.trim();
    }
    if (message.type === "transfer" && message.transfer) {
        return `[转账] ${fromCents(message.transfer.cents)} VTX ${transferStatusText(message.transfer)}`;
    }
    if (message.type === "uno") {
        const name = message.uno && message.uno.name ? ` ${message.uno.name}` : "";
        return `[UNO 邀请]${name}`;
    }
    if (message.card) {
        const label = message.card.site || "分享";
        return `[${label}] ${message.card.title || ""}`.trim();
    }
    return String(message.text || "");
}

function transferStatusText(transfer) {
    if (!transfer) {
        return "";
    }
    if (transfer.status === "claimed") {
        return "已收款";
    }
    if (transfer.status === "refunded") {
        return "已退回";
    }
    if (transfer.status === "expired" || (Number(transfer.expiresAt) && Number(transfer.expiresAt) < Date.now())) {
        return "已过期";
    }
    return "待收款";
}

function messageSnippet(message, limit = 80) {
    const text = messagePreview(message);
    return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function messageView(message, options = {}) {
    if (!message) {
        return null;
    }
    const fullText = message.recalled ? "" : String(message.text || "");
    /* 会话列表只需要预览：长消息不再把整段正文塞进每次轮询的响应里 */
    const text = options.compact && fullText.length > 200 ? `${fullText.slice(0, 200)}…` : fullText;
    return {
        id: message.id,
        conversation: message.conversation || "",
        sender: message.sender,
        senderName: message.senderName || "",
        type: message.type || "text",
        text,
        media: message.recalled ? null : (message.media || null),
        card: message.recalled ? null : (message.card || null),
        replyTo: message.replyTo || null,
        mentions: Array.isArray(message.mentions) ? message.mentions : [],
        forwarded: Boolean(message.forwarded),
        recalled: Boolean(message.recalled),
        system: Boolean(message.system),
        packet: message.recalled ? null : (message.packet || null),
        transfer: message.recalled ? null : (message.transfer || null),
        uno: message.recalled ? null : (message.uno || null),
        at: Number(message.at) || 0,
        time: message.time || ""
    };
}

function visibleChatMessages(messages, entry) {
    const since = Math.max(Number(entry && entry.clearedAt) || 0, 0);
    return messages.filter((item) => (Number(item.at) || 0) > since);
}

function chatUnreadCount(messages, entry, login) {
    if (!entry) {
        return 0;
    }
    const since = Math.max(Number(entry.lastRead) || 0, Number(entry.clearedAt) || 0);
    return messages.filter((item) => (Number(item.at) || 0) > since && item.sender !== login && !item.system).length;
}

/* 1.5.0：未读里有几条 @ 了我 */
function chatUnreadMentionCount(messages, entry, login) {
    if (!entry || !login) {
        return 0;
    }
    const since = Math.max(Number(entry.lastRead) || 0, Number(entry.clearedAt) || 0);
    return messages.filter((item) => (Number(item.at) || 0) > since
        && item.sender !== login
        && !item.system
        && Array.isArray(item.mentions)
        && item.mentions.includes(login)).length;
}

function conversationView(env, conv, entry, messages, login, accounts) {
    const peerLogin = conv.type === "direct"
        ? (conv.members || []).find((item) => item !== login) || ""
        : "";
    const name = conv.type === "direct"
        ? chatDisplayName(accounts, peerLogin || login)
        : String(conv.name || "群聊");
    const announcementText = conv.announcement && conv.announcement.text
        ? String(conv.announcement.text)
        : "";
    const announcementHidden = Boolean(
        announcementText
        && entry
        && String(entry.announcementHiddenText || "") === announcementText
    );

    return {
        id: conv.id,
        type: conv.type,
        name,
        no: Number(conv.no) || 0,
        peer: peerLogin,
        peerName: peerLogin ? chatDisplayName(accounts, peerLogin) : "",
        public: Boolean(conv.public),
        description: String(conv.description || ""),
        memberCount: conv.public ? Object.keys(accounts).length : (conv.members || []).length,
        owner: conv.owner || "",
        admins: conv.admins || [],
        announcement: conv.announcement || null,
        announcementHidden,
        createdAt: conv.createdAt || "",
        dissolved: Boolean(conv.dissolved),
        dissolvedAt: conv.dissolvedAt || "",
        dissolvedBy: conv.dissolvedBy || "",
        dissolvedByName: conv.dissolvedBy ? chatDisplayName(accounts, conv.dissolvedBy) : "",
        pinned: Boolean(entry && entry.pinned),
        muted: Boolean(entry && entry.muted),
        hidden: Boolean(entry && entry.hidden),
        unread: chatUnreadCount(messages, entry, login),
        mentionUnread: chatUnreadMentionCount(messages, entry, login),
        lastRead: Number(entry && entry.lastRead) || 0,
        lastMessage: messageView(conv.lastMessage, { compact: true }),
        updatedAt: Number(conv.lastMessage && conv.lastMessage.at) || 0
    };
}

function conversationTargets(conv, accounts) {
    if (conv.public) {
        return Object.keys(accounts);
    }
    return Array.isArray(conv.members) ? conv.members.slice() : [];
}

/* ───────── 1.0.0：群号（QQ 式） ───────── */

async function uniqueGroupNumber(env) {
    const index = await readChatIndex(env);
    const used = new Set();
    for (const id of index) {
        const conv = await readConversation(env, id);
        const value = Number(conv && conv.no);
        if (value) {
            used.add(value);
        }
    }
    for (let attempt = 0; attempt < 30; attempt += 1) {
        const span = CHAT_GROUP_NUMBER_MAX - CHAT_GROUP_NUMBER_MIN + 1;
        const candidate = CHAT_GROUP_NUMBER_MIN + Math.floor(Math.random() * span);
        if (!used.has(candidate)) {
            return candidate;
        }
    }
    return CHAT_GROUP_NUMBER_MIN + used.size + 1;
}

async function ensureGroupNumber(env, conv) {
    if (!conv || conv.type !== "group" || Number(conv.no)) {
        return conv;
    }
    conv.no = await uniqueGroupNumber(env);
    await saveConversation(env, conv);
    return conv;
}

async function findGroupByNumber(env, number) {
    const target = Number(number);
    if (!Number.isFinite(target) || target <= 0) {
        return null;
    }
    const index = await readChatIndex(env);
    for (const id of index) {
        const conv = await readConversation(env, id);
        if (conv && conv.type === "group" && Number(conv.no) === target) {
            return conv;
        }
    }
    return null;
}

function chatMemberOf(conv, login) {
    if (conv.public) {
        return true;
    }
    return Array.isArray(conv.members) && conv.members.includes(login);
}

function canManageGroup(env, conv, login) {
    if (!conv || conv.type !== "group") {
        return false;
    }
    return isPlatformAdmin(env, login)
        || conv.owner === login
        || (Array.isArray(conv.admins) && conv.admins.includes(login));
}

function canOwnGroup(env, conv, login) {
    return isPlatformAdmin(env, login) || conv.owner === login;
}

function chatGroupDissolved(conv) {
    return Boolean(conv && conv.type === "group" && !conv.public && conv.dissolved);
}

function chatDissolvedResponse(cors) {
    return jsonResponse({ error: "group_dissolved", message: "群聊已解散，只能查看历史消息" }, 410, cors);
}

async function notifyChat(env, targets, event, exclude) {
    if (!env.CHAT || typeof env.CHAT.idFromName !== "function") {
        return;
    }
    const list = Array.from(new Set((targets || []).filter((item) => typeof item === "string" && item))).slice(0, 500);
    if (!list.length) {
        return;
    }
    try {
        const stub = env.CHAT.get(env.CHAT.idFromName("hub"));
        await stub.fetch("https://chat-hub/notify", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ targets: list, event, exclude: exclude || "" })
        });
    } catch (error) {
        /* 实时推送失败不能影响接口本身的成功 */
    }
}

function chatConversationId(value) {
    const id = String(value || "").trim();
    return CHAT_CONVERSATION_PATTERN.test(id) ? id : "";
}

/* 1.9.0：UNO 服务（牌局状态在 worker/uno.js 里，这里只注入聊天室已有的工具函数） */
const uno = createUno({
    jsonResponse,
    requireSession,
    readJsonBody,
    plainObject,
    randomCode,
    hasKv,
    chatEnabled,
    chatGuard,
    loadAccounts,
    notifyChat,
    withStoreLock
});

function chatNotAMember(cors) {
    return jsonResponse({ error: "forbidden", message: "你不在这个会话里" }, 403, cors);
}

async function loadConversationFor(env, id, login, cors) {
    const conv = await readConversation(env, id);
    if (!conv) {
        return { error: jsonResponse({ error: "not_found", message: "会话不存在" }, 404, cors) };
    }
    if (!chatMemberOf(conv, login) && !isPlatformAdmin(env, login)) {
        return { error: chatNotAMember(cors) };
    }
    return { conv };
}

async function handleChatConversations(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const accounts = await loadAccounts(env);
    if (!accounts[login]) {
        return jsonResponse({ error: "not_found", message: "账户不存在" }, 404, cors);
    }

    const conversations = await withStoreLock(async () => {
        await ensurePublicGroups(env);
        const record = await loadChatUser(env, login);
        const output = [];

        for (const entry of record.conversations) {
            if (!entry || !chatConversationId(entry.id)) {
                continue;
            }
            const conv = await readConversation(env, entry.id);
            if (!conv) {
                continue;
            }
            const messages = await readChatMessages(env, entry.id);
            output.push(conversationView(env, conv, entry, messages, login, accounts));
        }

        return output;
    });

    conversations.sort((left, right) => {
        if (left.pinned !== right.pinned) {
            return left.pinned ? -1 : 1;
        }
        return right.updatedAt - left.updatedAt;
    });

    return jsonResponse({
        ok: true,
        login,
        conversations: conversations.filter((item) => !item.hidden),
        hidden: conversations.filter((item) => item.hidden).map((item) => item.id)
    }, 200, cors);
}

async function ensureDirectConversation(env, a, b) {
    const key = chatDirectKey(a, b);
    const existingId = await env.ACCOUNTS_KV.get(key);

    if (existingId) {
        const existing = await readConversation(env, existingId);
        if (existing) {
            await ensureConversationEntry(env, a, existing.id);
            await ensureConversationEntry(env, b, existing.id);
            return existing;
        }
    }

    const now = shanghaiTimestamp();
    const conv = {
        id: `dm_${randomCode(9)}`,
        type: "direct",
        members: [a, b],
        admins: [],
        aliases: {},
        announcement: null,
        createdAt: now,
        updatedAt: now,
        lastMessage: null
    };

    await saveConversation(env, conv);
    await env.ACCOUNTS_KV.put(key, conv.id);
    await addToChatIndex(env, conv.id);
    await ensureConversationEntry(env, a, conv.id);
    await ensureConversationEntry(env, b, conv.id);
    return conv;
}

async function handleChatDirect(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const body = plainObject(await readJsonBody(request));
    const target = String(body.login || "").trim();

    if (!target || target === login) {
        return jsonResponse({ error: "bad_request", message: "请选择要聊天的用户" }, 400, cors);
    }

    const accounts = await loadAccounts(env);
    if (!accounts[login] || !accounts[target]) {
        return jsonResponse({ error: "not_found", message: "账户不存在" }, 404, cors);
    }

    if (!isPlatformAdmin(env, login)) {
        const mine = await readChatUser(env, login);
        if (!mine.friends.some((item) => item.login === target)) {
            return jsonResponse({ error: "not_friend", message: "只能和好友发起单聊，请先添加好友" }, 403, cors);
        }
        if (mine.blocked.includes(target)) {
            return jsonResponse({ error: "blocked", message: "你已拉黑对方，无法发起聊天" }, 403, cors);
        }
        const peer = await readChatUser(env, target);
        if (peer.blocked.includes(login)) {
            return jsonResponse({ error: "blocked", message: "对方已将你拉黑" }, 403, cors);
        }
    }

    const result = await withStoreLock(async () => {
        await ensurePublicGroups(env);
        const conv = await ensureDirectConversation(env, login, target);
        const record = await loadChatUser(env, login);
        const messages = await readChatMessages(env, conv.id);
        const view = conversationView(env, conv, chatEntry(record, conv.id), messages, login, accounts);
        const peerRecord = await readChatUser(env, target);
        return {
            conv,
            view,
            peer: {
                login: target,
                username: chatDisplayName(accounts, target),
                friend: record.friends.some((item) => item.login === target),
                theyAreFriend: peerRecord.friends.some((item) => item.login === login)
            }
        };
    });

    return jsonResponse({ ok: true, conversation: result.view, peer: result.peer }, 200, cors);
}

function normalizeGroupName(value) {
    const name = String(value || "").replace(/\s+/g, " ").trim();
    if (!name) {
        throw new HttpError(400, "bad_request", "群聊名称不能为空");
    }
    if (name.length > CHAT_GROUP_NAME_MAX) {
        throw new HttpError(400, "bad_request", `群聊名称最长 ${CHAT_GROUP_NAME_MAX} 个字符`);
    }
    return name;
}

async function handleChatCreateGroup(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const body = plainObject(await readJsonBody(request));
    const accounts = await loadAccounts(env);
    if (!accounts[login]) {
        return jsonResponse({ error: "not_found", message: "账户不存在" }, 404, cors);
    }

    const name = normalizeGroupName(body.name);
    const requested = Array.isArray(body.members) ? body.members : [];
    const members = Array.from(new Set([login, ...requested.map((item) => String(item || "").trim())].filter(Boolean)));

    if (members.length > CHAT_GROUP_MAX_MEMBERS) {
        return jsonResponse({ error: "bad_request", message: `群成员不能超过 ${CHAT_GROUP_MAX_MEMBERS} 人` }, 400, cors);
    }
    for (const member of members) {
        if (!accounts[member]) {
            return jsonResponse({ error: "bad_request", message: `用户 ${member} 不存在` }, 400, cors);
        }
    }

    const result = await withStoreLock(async () => {
        await ensurePublicGroups(env);
        const now = shanghaiTimestamp();
        const conv = {
            id: `g_${randomCode(9)}`,
            type: "group",
            name,
            no: await uniqueGroupNumber(env),
            public: false,
            owner: login,
            admins: [],
            members,
            aliases: {},
            announcement: null,
            createdAt: now,
            updatedAt: now,
            lastMessage: null
        };

        await saveConversation(env, conv);
        await addToChatIndex(env, conv.id);
        for (const member of members) {
            await ensureConversationEntry(env, member, conv.id);
        }

        const invited = members.filter((item) => item !== login);
        if (invited.length) {
            await appendSystemMessage(env, conv, `${chatDisplayName(accounts, login)} 邀请 ${invited.map((item) => chatDisplayName(accounts, item)).join("、")} 加入了群聊`);
            await saveConversation(env, conv);
        }

        const record = await loadChatUser(env, login);
        const messages = await readChatMessages(env, conv.id);
        return {
            view: conversationView(env, conv, chatEntry(record, conv.id), messages, login, accounts),
            targets: conversationTargets(conv, accounts)
        };
    });

    await notifyChat(env, result.targets, { type: "conversation:new", conversation: result.view });

    return jsonResponse({ ok: true, conversation: result.view }, 201, cors);
}

async function handleChatConversationDetail(request, env, cors, id) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const accounts = await loadAccounts(env);
    if (!accounts[login]) {
        return jsonResponse({ error: "not_found", message: "账户不存在" }, 404, cors);
    }

    const result = await withStoreLock(async () => {
        await ensurePublicGroups(env);
        const loaded = await loadConversationFor(env, id, login, cors);
        if (loaded.error) {
            return { error: loaded.error };
        }
        const conv = loaded.conv;
        await ensureGroupNumber(env, conv);
        const record = await loadChatUser(env, login);
        const messages = await readChatMessages(env, conv.id);
        const view = conversationView(env, conv, chatEntry(record, conv.id), messages, login, accounts);
        const memberLogins = conv.public ? Object.keys(accounts) : conv.members;
        const members = memberLogins.map((member) => ({
            login: member,
            username: chatDisplayName(accounts, member),
            uid: Number(accounts[member] && accounts[member].uid) || 0,
            alias: String(conv.aliases[member] || ""),
            owner: conv.owner === member,
            admin: (conv.admins || []).includes(member),
            friend: record.friends.some((item) => item.login === member),
            me: member === login
        }));

        return { view, members, conversation: conv };
    });

    if (result.error) {
        return result.error;
    }

    return jsonResponse({
        ok: true,
        conversation: result.view,
        members: result.members
    }, 200, cors);
}

async function handleChatMessagesList(request, env, cors, id) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const accounts = await loadAccounts(env);
    const url = new URL(request.url);
    const before = Number(url.searchParams.get("before")) || 0;
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || CHAT_PAGE_LIMIT, 1), 100);

    const result = await withStoreLock(async () => {
        await ensurePublicGroups(env);
        const loaded = await loadConversationFor(env, id, login, cors);
        if (loaded.error) {
            return { error: loaded.error };
        }
        const conv = loaded.conv;
        const record = await loadChatUser(env, login);
        const entry = chatEntry(record, conv.id);
        const all = visibleChatMessages(await readChatMessages(env, conv.id), entry);
        const filtered = before > 0 ? all.filter((item) => (Number(item.at) || 0) < before) : all;
        const page = filtered.slice(-limit);

        return {
            view: conversationView(env, conv, entry, all, login, accounts),
            messages: page.map(messageView),
            hasMore: filtered.length > page.length,
            oldest: page.length ? Number(page[0].at) || 0 : 0
        };
    });

    if (result.error) {
        return result.error;
    }

    return jsonResponse({
        ok: true,
        conversation: result.view,
        messages: result.messages,
        hasMore: result.hasMore,
        oldest: result.oldest,
        limit: CHAT_MESSAGE_LIMIT
    }, 200, cors);
}

async function buildReplyTarget(messages, replyToId) {
    if (!replyToId) {
        return null;
    }
    const source = messages.find((item) => item.id === replyToId);
    if (!source) {
        throw new HttpError(400, "bad_request", "引用的消息不存在");
    }
    return {
        id: source.id,
        sender: source.sender,
        senderName: source.senderName || "",
        type: source.type || "text",
        preview: messageSnippet(source, 40)
    };
}

async function handleChatSend(request, env, cors, id, compatRoom = "") {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const accounts = await loadAccounts(env);
    if (!accounts[login]) {
        return jsonResponse({ error: "not_found", message: "账户不存在" }, 404, cors);
    }

    const body = plainObject(await readJsonBody(request));
    const type = ["text", "image", "file"].includes(String(body.type || "text")) ? String(body.type || "text") : "text";
    const text = String(body.text ?? "").trim();
    const mentions = Array.isArray(body.mentions)
        ? Array.from(new Set(body.mentions.map((item) => String(item || "").trim()).filter(Boolean))).slice(0, 20)
        : [];

    if (type === "text" && !text) {
        return jsonResponse({ error: "bad_request", message: "消息内容不能为空" }, 400, cors);
    }
    /* 1.7.3：不再限制 500 字；只拦明显异常的 256 KB 以上单条消息 */
    if (new TextEncoder().encode(text).length > CHAT_TEXT_MAX_BYTES) {
        return jsonResponse({ error: "text_too_long", message: "单条消息最多 256 KB，请分成几条发送" }, 413, cors);
    }

    /* 3.1.0：消息里带站内链接时，服务端自动识别成分享卡片（聊天 / 私聊共用） */
    let card = null;
    if (text) {
        card = await resolveTextCard(env, text, socialBase(env, new URL(request.url).origin));
    }

    let media = null;
    if (type === "image" || type === "file") {
        const mediaId = String(body.mediaId || "").trim();
        if (!CHAT_MEDIA_ID_PATTERN.test(mediaId)) {
            return jsonResponse({ error: "bad_request", message: "缺少有效的 mediaId" }, 400, cors);
        }
        const meta = plainObject(await env.ACCOUNTS_KV.get(chatMediaMetaKey(mediaId), "json"));
        if (!meta.id) {
            return jsonResponse({ error: "media_expired", message: "图片或文件已过期（上传后 14 天自动删除）" }, 410, cors);
        }
        if (meta.uploader !== login && !isPlatformAdmin(env, login)) {
            return jsonResponse({ error: "forbidden", message: "不能发送别人上传的文件" }, 403, cors);
        }
        if (Number(meta.expiresAt) && Number(meta.expiresAt) < Date.now()) {
            return jsonResponse({ error: "media_expired", message: "图片或文件已过期（上传后 14 天自动删除）" }, 410, cors);
        }
        media = {
            id: meta.id,
            name: String(meta.name || "file"),
            type: String(meta.type || "application/octet-stream"),
            size: Number(meta.size) || 0,
            expiresAt: Number(meta.expiresAt) || 0
        };
    }

    const result = await withStoreLock(async () => {
        await ensurePublicGroups(env);
        const loaded = await loadConversationFor(env, id, login, cors);
        if (loaded.error) {
            return { error: loaded.error };
        }
        const conv = loaded.conv;
        if (chatGroupDissolved(conv)) {
            return { error: chatDissolvedResponse(cors) };
        }
        if (conv.type === "direct") {
            const peer = (conv.members || []).find((item) => item !== login);
            const mine = await readChatUser(env, login);
            const theirs = peer ? await readChatUser(env, peer) : null;
            if (mine.blocked.includes(peer) || (theirs && theirs.blocked.includes(login))) {
                return { error: jsonResponse({ error: "blocked", message: "对方已被拉黑，无法发送消息" }, 403, cors) };
            }
            if (!isPlatformAdmin(env, login) && peer && !mine.friends.some((item) => item.login === peer)) {
                return { error: jsonResponse({ error: "not_friend", message: "你们已经不是好友了" }, 403, cors) };
            }
        }

        const messages = await readChatMessages(env, conv.id);
        const replyTo = await buildReplyTarget(messages, String(body.replyTo || "").trim());
        const at = Date.now();
        const memberList = conv.public ? Object.keys(accounts) : conv.members;
        const validMentions = mentions.filter((item) => memberList.includes(item));
        const message = {
            id: randomCode(9),
            conversation: conv.id,
            sender: login,
            senderName: chatMemberAlias(conv, accounts, login),
            type,
            text,
            media,
            card,
            replyTo,
            mentions: validMentions,
            forwarded: false,
            at,
            time: shanghaiTimestamp(at)
        };

        await appendMessage(env, conv, message);
        await saveConversation(env, conv);

        if (conv.type === "direct") {
            for (const member of conv.members) {
                await ensureConversationEntry(env, member, conv.id);
            }
        }

        return {
            conv,
            message,
            targets: conversationTargets(conv, accounts),
            view: conversationView(
                env,
                conv,
                chatEntry(await loadChatUser(env, login), conv.id),
                [...messages, message],
                login,
                accounts
            )
        };
    });

    if (result.error) {
        return result.error;
    }

    const event = {
        type: "message",
        conversation: result.view,
        message: messageView(result.message)
    };
    await notifyChat(env, result.targets, event);

    if (compatRoom) {
        return jsonResponse({
            ok: true,
            room: compatRoom,
            message: result.message,
            view: messageView(result.message)
        }, 201, cors);
    }

    return jsonResponse({
        ok: true,
        conversation: result.view,
        message: messageView(result.message)
    }, 201, cors);
}

/* 1.9.0：把 UNO 房间邀请发到单聊 / 群聊里 */
async function handleChatUnoInvite(request, env, cors, id) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }
    const login = session.payload.sub;
    const accounts = await loadAccounts(env);
    if (!accounts[login]) {
        return jsonResponse({ error: "not_found", message: "账户不存在" }, 404, cors);
    }

    const body = plainObject(await readJsonBody(request));
    const roomId = String(body.roomId || "").trim();
    const info = await uno.inviteInfo(env, roomId, login);
    if (info.error) {
        const status = info.error.code === "not_found" ? 404 : (info.error.code === "forbidden" ? 403 : 400);
        return jsonResponse({ error: info.error.code, message: info.error.message }, status, cors);
    }

    const result = await withStoreLock(async () => {
        await ensurePublicGroups(env);
        const loaded = await loadConversationFor(env, id, login, cors);
        if (loaded.error) {
            return { error: loaded.error };
        }
        const conv = loaded.conv;
        if (chatGroupDissolved(conv)) {
            return { error: chatDissolvedResponse(cors) };
        }
        if (conv.type === "direct") {
            const peer = (conv.members || []).find((item) => item !== login);
            const mine = await readChatUser(env, login);
            const theirs = peer ? await readChatUser(env, peer) : null;
            if (mine.blocked.includes(peer) || (theirs && theirs.blocked.includes(login))) {
                return { error: jsonResponse({ error: "blocked", message: "对方已被拉黑，无法发送消息" }, 403, cors) };
            }
            if (!isPlatformAdmin(env, login) && peer && !mine.friends.some((item) => item.login === peer)) {
                return { error: jsonResponse({ error: "not_friend", message: "你们已经不是好友了" }, 403, cors) };
            }
        }

        const at = Date.now();
        const message = {
            id: randomCode(9),
            conversation: conv.id,
            sender: login,
            senderName: chatMemberAlias(conv, accounts, login),
            type: "uno",
            text: `邀请你玩 UNO：${info.invite.name}`,
            uno: info.invite,
            replyTo: null,
            mentions: [],
            forwarded: false,
            at,
            time: shanghaiTimestamp(at)
        };
        await appendMessage(env, conv, message);
        await saveConversation(env, conv);
        if (conv.type === "direct") {
            for (const member of conv.members) {
                await ensureConversationEntry(env, member, conv.id);
            }
        }
        const messages = await readChatMessages(env, conv.id);
        return {
            conv,
            message,
            targets: conversationTargets(conv, accounts),
            view: conversationView(
                env,
                conv,
                chatEntry(await loadChatUser(env, login), conv.id),
                messages,
                login,
                accounts
            )
        };
    });

    if (result.error) {
        return result.error;
    }

    await notifyChat(env, result.targets, {
        type: "message",
        conversation: result.view,
        message: messageView(result.message)
    });

    return jsonResponse({
        ok: true,
        conversation: result.view,
        message: messageView(result.message)
    }, 201, cors);
}

async function handleChatRead(request, env, cors, id) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const result = await withStoreLock(async () => {
        const loaded = await loadConversationFor(env, id, login, cors);
        if (loaded.error) {
            return { error: loaded.error };
        }
        const record = await loadChatUser(env, login);
        let entry = chatEntry(record, id);
        if (!entry) {
            entry = { id, pinned: false, muted: false, joinedAt: shanghaiTimestamp(), lastRead: 0, clearedAt: 0, hidden: false };
            record.conversations.push(entry);
        }
        entry.lastRead = Date.now();
        await saveChatUser(env, login, record);
        return { ok: true, lastRead: entry.lastRead };
    });

    if (result.error) {
        return result.error;
    }

    return jsonResponse({ ok: true, conversation: id, lastRead: result.lastRead }, 200, cors);
}

async function handleChatTyping(request, env, cors, id) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const accounts = await loadAccounts(env);
    const conv = await readConversation(env, id);
    if (!conv || !chatMemberOf(conv, login)) {
        return jsonResponse({ ok: true, skipped: true }, 200, cors);
    }

    const targets = conversationTargets(conv, accounts).filter((item) => item !== login);
    await notifyChat(env, targets, {
        type: "typing",
        conversation: id,
        login,
        name: chatMemberAlias(conv, accounts, login)
    });

    return jsonResponse({ ok: true }, 200, cors);
}

async function handleChatSettings(request, env, cors, id) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const body = plainObject(await readJsonBody(request));
    const result = await withStoreLock(async () => {
        const loaded = await loadConversationFor(env, id, login, cors);
        if (loaded.error) {
            return { error: loaded.error };
        }
        const record = await loadChatUser(env, login);
        let entry = chatEntry(record, id);
        if (!entry) {
            entry = { id, pinned: false, muted: false, joinedAt: shanghaiTimestamp(), lastRead: 0, clearedAt: 0, hidden: false };
            record.conversations.push(entry);
        }
        if (body.pinned !== undefined) {
            entry.pinned = Boolean(body.pinned);
        }
        if (body.muted !== undefined) {
            entry.muted = Boolean(body.muted);
        }
        if (body.hidden !== undefined) {
            entry.hidden = Boolean(body.hidden);
        }
        if (body.announcementHiddenText !== undefined) {
            entry.announcementHiddenText = String(body.announcementHiddenText || "").slice(0, 1000);
        }
        await saveChatUser(env, login, record);
        return { entry };
    });

    if (result.error) {
        return result.error;
    }

    return jsonResponse({
        ok: true,
        conversation: id,
        pinned: Boolean(result.entry.pinned),
        muted: Boolean(result.entry.muted),
        hidden: Boolean(result.entry.hidden),
        announcementHiddenText: String(result.entry.announcementHiddenText || "")
    }, 200, cors);
}

async function handleChatNearby(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }
    if (throttled(nearbyAttempts, clientIp(request), 60 * 1000, 20)) {
        return jsonResponse({ error: "too_many_requests", message: "定位太频繁了，请稍后再试" }, 429, cors);
    }
    const login = session.payload.sub;
    const body = plainObject(await readJsonBody(request));
    const latitude = Number(body.latitude ?? body.lat);
    const longitude = Number(body.longitude ?? body.lng);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)
        || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
        return jsonResponse({ error: "bad_request", message: "经纬度不合法" }, 400, cors);
    }

    /* 只存约 100 米精度，并让 KV 在 30 分钟后自动删除；不保存原始 GPS。 */
    const rounded = {
        lat: Math.round(latitude * 1000) / 1000,
        lng: Math.round(longitude * 1000) / 1000,
        at: Date.now()
    };
    await env.ACCOUNTS_KV.put(chatLocationKey(login), JSON.stringify(rounded), {
        expirationTtl: CHAT_LOCATION_TTL_SECONDS
    });

    const accounts = await loadAccounts(env);
    const me = await readChatUser(env, login);
    const listed = await env.ACCOUNTS_KV.list({
        prefix: CHAT_LOCATION_PREFIX,
        limit: CHAT_NEARBY_MAX_ACCOUNTS
    });
    const items = [];

    for (const key of listed.keys || []) {
        const otherLogin = String(key.name || "").slice(CHAT_LOCATION_PREFIX.length);
        if (!otherLogin || otherLogin === login || !accounts[otherLogin]) {
            continue;
        }
        const location = plainObject(await env.ACCOUNTS_KV.get(key.name, "json"));
        const otherLat = Number(location.lat);
        const otherLng = Number(location.lng);
        const at = Number(location.at) || 0;
        if (!Number.isFinite(otherLat) || !Number.isFinite(otherLng)
            || Math.abs(otherLat) > 90 || Math.abs(otherLng) > 180) {
            continue;
        }
        if (at && Date.now() - at > CHAT_LOCATION_TTL_SECONDS * 1000) {
            continue;
        }
        const km = distanceKm(rounded.lat, rounded.lng, otherLat, otherLng);
        if (km > CHAT_NEARBY_RADIUS_KM) {
            continue;
        }
        const other = await readChatUser(env, otherLogin);
        if (me.blocked.includes(otherLogin) || other.blocked.includes(login)) {
            continue;
        }
        const account = accounts[otherLogin] || {};
        items.push({
            login: otherLogin,
            uid: Number(account.uid) || 0,
            username: String(account.username || otherLogin),
            distanceKm: Math.max(0.1, Math.round(km * 10) / 10),
            friend: me.friends.some((item) => item && item.login === otherLogin),
            at
        });
    }

    items.sort((left, right) => left.distanceKm - right.distanceKm || left.uid - right.uid);
    return jsonResponse({
        ok: true,
        radiusKm: CHAT_NEARBY_RADIUS_KM,
        count: Math.min(items.length, CHAT_NEARBY_MAX_RESULTS),
        items: items.slice(0, CHAT_NEARBY_MAX_RESULTS),
        updatedAt: rounded.at
    }, 200, cors);
}

async function handleChatClear(request, env, cors, id) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const result = await withStoreLock(async () => {
        const loaded = await loadConversationFor(env, id, login, cors);
        if (loaded.error) {
            return { error: loaded.error };
        }
        const record = await loadChatUser(env, login);
        const entry = chatEntry(record, id);
        if (entry) {
            entry.clearedAt = Date.now();
            entry.lastRead = entry.clearedAt;
            await saveChatUser(env, login, record);
        }
        return { ok: true };
    });

    if (result.error) {
        return result.error;
    }

    return jsonResponse({ ok: true, conversation: id }, 200, cors);
}

async function handleChatLeave(request, env, cors, id) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const accounts = await loadAccounts(env);
    const result = await withStoreLock(async () => {
        const loaded = await loadConversationFor(env, id, login, cors);
        if (loaded.error) {
            return { error: loaded.error };
        }
        const conv = loaded.conv;
        const record = await loadChatUser(env, login);

        if (conv.type === "direct" || conv.public) {
            record.conversations = record.conversations.filter((item) => item.id !== id);
            await saveChatUser(env, login, record);
            return { removed: true, targets: [login], system: "" };
        }

        if (chatGroupDissolved(conv)) {
            /* 已解散的群聊对成员只是只读历史，退出等同于删除自己的会话 */
            record.conversations = record.conversations.filter((item) => item.id !== id);
            await saveChatUser(env, login, record);
            return { removed: true, targets: [], system: "" };
        }

        if (conv.owner === login) {
            const candidates = conv.members.filter((item) => item !== login);
            if (!candidates.length) {
                await deleteChatConversation(env, conv);
                return { removed: true, dissolved: true, targets: conv.members.slice(), system: "" };
            }
            const nextOwner = candidates[0];
            conv.owner = nextOwner;
            conv.admins = conv.admins.filter((item) => item !== nextOwner);
            await appendSystemMessage(env, conv, `${chatDisplayName(accounts, login)} 把群主转让给了 ${chatDisplayName(accounts, nextOwner)}，并退出了群聊`);
        } else {
            await appendSystemMessage(env, conv, `${chatMemberAlias(conv, accounts, login)} 退出了群聊`);
        }

        conv.members = conv.members.filter((item) => item !== login);
        conv.admins = conv.admins.filter((item) => item !== login);
        delete conv.aliases[login];
        await saveConversation(env, conv);

        const nextRecord = await readChatUser(env, login);
        nextRecord.conversations = nextRecord.conversations.filter((item) => item.id !== id);
        await saveChatUser(env, login, nextRecord);

        return { removed: true, targets: conv.members.slice(), system: "" };
    });

    if (result.error) {
        return result.error;
    }

    await notifyChat(env, result.targets, { type: "conversation:remove", conversation: id, login });
    return jsonResponse({ ok: true, conversation: id, left: true }, 200, cors);
}

async function deleteChatConversation(env, conv, extraMembers = []) {
    await env.ACCOUNTS_KV.delete(chatMessagesKey(conv.id));
    await env.ACCOUNTS_KV.delete(chatConversationKey(conv.id));
    await removeFromChatIndex(env, conv.id);

    if (conv.type === "direct") {
        const [a, b] = conv.members || [];
        if (a && b) {
            await env.ACCOUNTS_KV.delete(chatDirectKey(a, b));
        }
    }

    const members = conv.public ? extraMembers : (conv.members || []);
    for (const member of members) {
        const record = await readChatUser(env, member);
        const kept = record.conversations.filter((item) => item.id !== conv.id);
        if (kept.length !== record.conversations.length) {
            record.conversations = kept;
            await saveChatUser(env, member, record);
        }
    }
}

async function handleChatDeleteConversation(request, env, cors, id) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const accounts = await loadAccounts(env);
    const result = await withStoreLock(async () => {
        const loaded = await loadConversationFor(env, id, login, cors);
        if (loaded.error) {
            return { error: loaded.error };
        }
        const conv = loaded.conv;

        if (conv.type === "direct") {
            const record = await loadChatUser(env, login);
            record.conversations = record.conversations.filter((item) => item.id !== id);
            await saveChatUser(env, login, record);
            return { mode: "hide", targets: [login] };
        }

        if (conv.public) {
            if (!isPlatformAdmin(env, login)) {
                return { error: jsonResponse({ error: "forbidden", message: "公共频道只有站主可以解散，其他人可以退出" }, 403, cors) };
            }
            const groups = await readPublicGroups(env);
            if (groups.length <= 1) {
                return { error: jsonResponse({ error: "bad_request", message: "至少需要保留一个公共频道" }, 400, cors) };
            }
            const targets = Object.keys(accounts);
            await savePublicGroups(env, groups.filter((item) => item.id !== id));
            await appendSystemMessage(env, conv, `${chatDisplayName(accounts, login)} 解散了公共频道`);
            await saveConversation(env, conv);
            await deleteChatConversation(env, conv, targets);
            return { mode: "public-delete", targets, removed: true };
        }

        if (!canOwnGroup(env, conv, login)) {
            return { error: jsonResponse({ error: "forbidden", message: "只有群主或站主可以解散群聊" }, 403, cors) };
        }

        if (chatGroupDissolved(conv)) {
            return { mode: "dissolve", targets: conversationTargets(conv, accounts) };
        }

        const targets = conversationTargets(conv, accounts);
        conv.dissolved = true;
        conv.dissolvedAt = shanghaiTimestamp();
        conv.dissolvedBy = login;
        await appendSystemMessage(env, conv, `${chatDisplayName(accounts, login)} 解散了群聊`);
        await saveConversation(env, conv);
        return { mode: "dissolve", targets, dissolved: true };
    });

    if (result.error) {
        return result.error;
    }

    if (result.dissolved) {
        await notifyChat(env, result.targets, { type: "conversation:dissolved", conversation: id, login });
    } else if (result.removed) {
        await notifyChat(env, result.targets, { type: "conversation:remove", conversation: id, by: login });
    }
    return jsonResponse({ ok: true, conversation: id, mode: result.mode, dissolved: result.mode === "dissolve" }, 200, cors);
}

async function handleChatRename(request, env, cors, id) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const accounts = await loadAccounts(env);
    const body = plainObject(await readJsonBody(request));

    const result = await withStoreLock(async () => {
        const loaded = await loadConversationFor(env, id, login, cors);
        if (loaded.error) {
            return { error: loaded.error };
        }
        const conv = loaded.conv;
        if (chatGroupDissolved(conv)) {
            return { error: chatDissolvedResponse(cors) };
        }
        if (conv.public) {
            if (!isPlatformAdmin(env, login)) {
                return { error: jsonResponse({ error: "forbidden", message: "只有站主可以修改公共频道名称" }, 403, cors) };
            }
        } else if (conv.type !== "group" || !canManageGroup(env, conv, login)) {
            return { error: jsonResponse({ error: "forbidden", message: "只有群主或管理员可以修改群名" }, 403, cors) };
        }
        const name = normalizeGroupName(body.name);
        const before = conv.name;
        conv.name = name;
        if (conv.public) {
            const groups = await readPublicGroups(env);
            const index = groups.findIndex((item) => item.id === conv.id);
            if (index >= 0) {
                groups[index] = { ...groups[index], name };
                await savePublicGroups(env, groups);
            }
        }
        await appendSystemMessage(env, conv, `${chatDisplayName(accounts, login)} 把群名从「${before}」改成了「${name}」`);
        await saveConversation(env, conv);
        const record = await loadChatUser(env, login);
        const messages = await readChatMessages(env, conv.id);
        return {
            view: conversationView(env, conv, chatEntry(record, conv.id), messages, login, accounts),
            targets: conversationTargets(conv, accounts)
        };
    });

    if (result.error) {
        return result.error;
    }

    await notifyChat(env, result.targets, { type: "conversation:update", conversation: result.view });
    return jsonResponse({ ok: true, conversation: result.view }, 200, cors);
}

async function handleChatAnnouncement(request, env, cors, id) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const accounts = await loadAccounts(env);
    const body = plainObject(await readJsonBody(request));
    const text = String(body.text ?? "").trim();

    if (text.length > CHAT_ANNOUNCEMENT_MAX) {
        return jsonResponse({ error: "bad_request", message: `群公告最长 ${CHAT_ANNOUNCEMENT_MAX} 个字符` }, 400, cors);
    }

    const result = await withStoreLock(async () => {
        const loaded = await loadConversationFor(env, id, login, cors);
        if (loaded.error) {
            return { error: loaded.error };
        }
        const conv = loaded.conv;
        if (chatGroupDissolved(conv)) {
            return { error: chatDissolvedResponse(cors) };
        }
        if (conv.type !== "group" || !canManageGroup(env, conv, login)) {
            return { error: jsonResponse({ error: "forbidden", message: "只有群主或管理员可以发布群公告" }, 403, cors) };
        }

        if (!text) {
            conv.announcement = null;
        } else {
            conv.announcement = {
                text,
                author: login,
                authorName: chatDisplayName(accounts, login),
                time: shanghaiTimestamp(),
                pinned: body.pinned === undefined ? Boolean(conv.announcement && conv.announcement.pinned) : Boolean(body.pinned)
            };
            await appendSystemMessage(env, conv, `${chatDisplayName(accounts, login)} 更新了群公告`);
        }
        await saveConversation(env, conv);

        const record = await loadChatUser(env, login);
        const messages = await readChatMessages(env, conv.id);
        return {
            view: conversationView(env, conv, chatEntry(record, conv.id), messages, login, accounts),
            targets: conversationTargets(conv, accounts)
        };
    });

    if (result.error) {
        return result.error;
    }

    await notifyChat(env, result.targets, { type: "conversation:update", conversation: result.view });
    return jsonResponse({ ok: true, conversation: result.view }, 200, cors);
}

async function handleChatAnnouncementPin(request, env, cors, id) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const accounts = await loadAccounts(env);
    const body = plainObject(await readJsonBody(request));

    const result = await withStoreLock(async () => {
        const loaded = await loadConversationFor(env, id, login, cors);
        if (loaded.error) {
            return { error: loaded.error };
        }
        const conv = loaded.conv;
        if (chatGroupDissolved(conv)) {
            return { error: chatDissolvedResponse(cors) };
        }
        if (conv.type !== "group" || !canManageGroup(env, conv, login)) {
            return { error: jsonResponse({ error: "forbidden", message: "只有群主或管理员可以置顶群公告" }, 403, cors) };
        }
        if (!conv.announcement) {
            return { error: jsonResponse({ error: "not_found", message: "这个群还没有群公告" }, 404, cors) };
        }
        conv.announcement.pinned = body.pinned === undefined ? !conv.announcement.pinned : Boolean(body.pinned);
        await saveConversation(env, conv);

        const record = await loadChatUser(env, login);
        const messages = await readChatMessages(env, conv.id);
        return {
            view: conversationView(env, conv, chatEntry(record, conv.id), messages, login, accounts),
            targets: conversationTargets(conv, accounts)
        };
    });

    if (result.error) {
        return result.error;
    }

    await notifyChat(env, result.targets, { type: "conversation:update", conversation: result.view });
    return jsonResponse({ ok: true, conversation: result.view }, 200, cors);
}

async function handleChatMemberAlias(request, env, cors, id) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const accounts = await loadAccounts(env);
    const body = plainObject(await readJsonBody(request));
    const alias = String(body.alias ?? "").replace(/\s+/g, " ").trim();

    if (alias.length > CHAT_ALIAS_MAX) {
        return jsonResponse({ error: "bad_request", message: `群昵称最长 ${CHAT_ALIAS_MAX} 个字符` }, 400, cors);
    }

    const result = await withStoreLock(async () => {
        const loaded = await loadConversationFor(env, id, login, cors);
        if (loaded.error) {
            return { error: loaded.error };
        }
        const conv = loaded.conv;
        if (chatGroupDissolved(conv)) {
            return { error: chatDissolvedResponse(cors) };
        }
        if (conv.type !== "group") {
            return { error: jsonResponse({ error: "bad_request", message: "单聊没有群昵称" }, 400, cors) };
        }
        if (alias) {
            conv.aliases[login] = alias;
        } else {
            delete conv.aliases[login];
        }
        await saveConversation(env, conv);
        const record = await loadChatUser(env, login);
        const messages = await readChatMessages(env, conv.id);
        return {
            view: conversationView(env, conv, chatEntry(record, conv.id), messages, login, accounts),
            targets: conversationTargets(conv, accounts)
        };
    });

    if (result.error) {
        return result.error;
    }

    await notifyChat(env, result.targets, { type: "conversation:update", conversation: result.view });
    return jsonResponse({ ok: true, conversation: result.view }, 200, cors);
}

async function handleChatAddMembers(request, env, cors, id) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const accounts = await loadAccounts(env);
    const body = plainObject(await readJsonBody(request));
    const requested = Array.isArray(body.members)
        ? Array.from(new Set(body.members.map((item) => String(item || "").trim()).filter(Boolean)))
        : [];

    if (!requested.length) {
        return jsonResponse({ error: "bad_request", message: "请选择要邀请的用户" }, 400, cors);
    }
    for (const member of requested) {
        if (!accounts[member]) {
            return jsonResponse({ error: "bad_request", message: `用户 ${member} 不存在` }, 400, cors);
        }
    }

    const result = await withStoreLock(async () => {
        const loaded = await loadConversationFor(env, id, login, cors);
        if (loaded.error) {
            return { error: loaded.error };
        }
        const conv = loaded.conv;
        if (chatGroupDissolved(conv)) {
            return { error: chatDissolvedResponse(cors) };
        }
        if (conv.type !== "group") {
            return { error: jsonResponse({ error: "bad_request", message: "单聊不能邀请成员" }, 400, cors) };
        }
        if (conv.public) {
            return { error: jsonResponse({ error: "bad_request", message: "公共频道无需邀请" }, 400, cors) };
        }

        const added = requested.filter((item) => !conv.members.includes(item));
        if (!added.length) {
            return { error: jsonResponse({ error: "bad_request", message: "对方已经在群里了" }, 400, cors) };
        }
        if (conv.members.length + added.length > CHAT_GROUP_MAX_MEMBERS) {
            return { error: jsonResponse({ error: "bad_request", message: `群成员不能超过 ${CHAT_GROUP_MAX_MEMBERS} 人` }, 400, cors) };
        }

        conv.members.push(...added);
        await appendSystemMessage(env, conv, `${chatMemberAlias(conv, accounts, login)} 邀请 ${added.map((item) => chatDisplayName(accounts, item)).join("、")} 加入了群聊`);
        await saveConversation(env, conv);

        for (const member of added) {
            await ensureConversationEntry(env, member, conv.id);
        }

        const record = await loadChatUser(env, login);
        const messages = await readChatMessages(env, conv.id);
        return {
            view: conversationView(env, conv, chatEntry(record, conv.id), messages, login, accounts),
            targets: conversationTargets(conv, accounts),
            invited: added
        };
    });

    if (result.error) {
        return result.error;
    }

    await notifyChat(env, result.targets, { type: "conversation:update", conversation: result.view });
    await notifyChat(env, result.invited, { type: "conversation:new", conversation: result.view });
    return jsonResponse({ ok: true, conversation: result.view, added: result.invited }, 200, cors);
}

async function handleChatRemoveMember(request, env, cors, id, member) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const accounts = await loadAccounts(env);
    const target = String(member || "").trim();

    const result = await withStoreLock(async () => {
        const loaded = await loadConversationFor(env, id, login, cors);
        if (loaded.error) {
            return { error: loaded.error };
        }
        const conv = loaded.conv;
        if (chatGroupDissolved(conv)) {
            return { error: chatDissolvedResponse(cors) };
        }
        if (conv.type !== "group" || conv.public) {
            return { error: jsonResponse({ error: "bad_request", message: "这个会话不支持移除成员" }, 400, cors) };
        }
        if (target === login) {
            return { error: jsonResponse({ error: "bad_request", message: "退出群聊请使用 /leave" }, 400, cors) };
        }
        if (!conv.members.includes(target)) {
            return { error: jsonResponse({ error: "not_found", message: "该用户不在群里" }, 404, cors) };
        }
        if (!canManageGroup(env, conv, login)) {
            return { error: jsonResponse({ error: "forbidden", message: "只有群主或管理员可以移出成员" }, 403, cors) };
        }
        if (target === conv.owner) {
            return { error: jsonResponse({ error: "bad_request", message: "不能移出群主" }, 400, cors) };
        }
        if (conv.admins.includes(target) && conv.owner !== login && !isPlatformAdmin(env, login)) {
            return { error: jsonResponse({ error: "forbidden", message: "只有群主可以移出管理员" }, 403, cors) };
        }

        conv.members = conv.members.filter((item) => item !== target);
        conv.admins = conv.admins.filter((item) => item !== target);
        delete conv.aliases[target];
        await appendSystemMessage(env, conv, `${chatMemberAlias(conv, accounts, login)} 把 ${chatDisplayName(accounts, target)} 移出了群聊`);
        await saveConversation(env, conv);

        const targetRecord = await readChatUser(env, target);
        targetRecord.conversations = targetRecord.conversations.filter((item) => item.id !== id);
        await saveChatUser(env, target, targetRecord);

        const record = await loadChatUser(env, login);
        const messages = await readChatMessages(env, conv.id);
        return {
            view: conversationView(env, conv, chatEntry(record, conv.id), messages, login, accounts),
            targets: conversationTargets(conv, accounts),
            removed: target
        };
    });

    if (result.error) {
        return result.error;
    }

    await notifyChat(env, result.targets, { type: "conversation:update", conversation: result.view });
    await notifyChat(env, [result.removed], { type: "conversation:remove", conversation: id, login });
    return jsonResponse({ ok: true, conversation: result.view, removed: result.removed }, 200, cors);
}

async function handleChatTransferOwner(request, env, cors, id) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const accounts = await loadAccounts(env);
    const body = plainObject(await readJsonBody(request));
    const target = String(body.login || "").trim();

    const result = await withStoreLock(async () => {
        const loaded = await loadConversationFor(env, id, login, cors);
        if (loaded.error) {
            return { error: loaded.error };
        }
        const conv = loaded.conv;
        if (chatGroupDissolved(conv)) {
            return { error: chatDissolvedResponse(cors) };
        }
        if (conv.type !== "group" || conv.public) {
            return { error: jsonResponse({ error: "bad_request", message: "这个会话不能转让群主" }, 400, cors) };
        }
        if (!canOwnGroup(env, conv, login)) {
            return { error: jsonResponse({ error: "forbidden", message: "只有群主可以转让群主" }, 403, cors) };
        }
        if (!conv.members.includes(target)) {
            return { error: jsonResponse({ error: "bad_request", message: "只能把群主转让给群成员" }, 400, cors) };
        }
        if (target === conv.owner) {
            return { error: jsonResponse({ error: "bad_request", message: "对方已经是群主" }, 400, cors) };
        }

        conv.owner = target;
        conv.admins = conv.admins.filter((item) => item !== target);
        await appendSystemMessage(env, conv, `${chatDisplayName(accounts, login)} 把群主转让给了 ${chatDisplayName(accounts, target)}`);
        await saveConversation(env, conv);

        const record = await loadChatUser(env, login);
        const messages = await readChatMessages(env, conv.id);
        return {
            view: conversationView(env, conv, chatEntry(record, conv.id), messages, login, accounts),
            targets: conversationTargets(conv, accounts)
        };
    });

    if (result.error) {
        return result.error;
    }

    await notifyChat(env, result.targets, { type: "conversation:update", conversation: result.view });
    return jsonResponse({ ok: true, conversation: result.view }, 200, cors);
}

async function handleChatAdmins(request, env, cors, id, member, removing) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const accounts = await loadAccounts(env);
    const body = removing ? {} : plainObject(await readJsonBody(request));
    const target = removing ? String(member || "").trim() : String(body.login || "").trim();

    const result = await withStoreLock(async () => {
        const loaded = await loadConversationFor(env, id, login, cors);
        if (loaded.error) {
            return { error: loaded.error };
        }
        const conv = loaded.conv;
        if (chatGroupDissolved(conv)) {
            return { error: chatDissolvedResponse(cors) };
        }
        if (conv.type !== "group") {
            return { error: jsonResponse({ error: "bad_request", message: "单聊没有管理员" }, 400, cors) };
        }
        if (!canOwnGroup(env, conv, login)) {
            return { error: jsonResponse({ error: "forbidden", message: "只有群主可以设置管理员" }, 403, cors) };
        }
        if (!conv.members.includes(target) || target === conv.owner) {
            return { error: jsonResponse({ error: "bad_request", message: "只能设置群成员为管理员" }, 400, cors) };
        }

        if (removing) {
            if (!conv.admins.includes(target)) {
                return { error: jsonResponse({ error: "not_found", message: "对方不是管理员" }, 404, cors) };
            }
            conv.admins = conv.admins.filter((item) => item !== target);
            await appendSystemMessage(env, conv, `${chatDisplayName(accounts, target)} 被取消了管理员`);
        } else {
            if (conv.admins.includes(target)) {
                return { error: jsonResponse({ error: "bad_request", message: "对方已经是管理员" }, 400, cors) };
            }
            conv.admins.push(target);
            await appendSystemMessage(env, conv, `${chatDisplayName(accounts, target)} 成为了群管理员`);
        }
        await saveConversation(env, conv);

        const record = await loadChatUser(env, login);
        const messages = await readChatMessages(env, conv.id);
        return {
            view: conversationView(env, conv, chatEntry(record, conv.id), messages, login, accounts),
            targets: conversationTargets(conv, accounts)
        };
    });

    if (result.error) {
        return result.error;
    }

    await notifyChat(env, result.targets, { type: "conversation:update", conversation: result.view });
    return jsonResponse({ ok: true, conversation: result.view }, 200, cors);
}

async function handleChatRecall(request, env, cors, messageId) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const accounts = await loadAccounts(env);
    const url = new URL(request.url);
    const id = chatConversationId(url.searchParams.get("conversation"));

    if (!id) {
        return jsonResponse({ error: "bad_request", message: "缺少 conversation" }, 400, cors);
    }
    if (!CHAT_MESSAGE_ID_PATTERN.test(messageId)) {
        return jsonResponse({ error: "bad_request", message: "消息 id 不合法" }, 400, cors);
    }

    const result = await withStoreLock(async () => {
        const loaded = await loadConversationFor(env, id, login, cors);
        if (loaded.error) {
            return { error: loaded.error };
        }
        const conv = loaded.conv;
        const messages = await readChatMessages(env, id);
        const index = messages.findIndex((item) => item.id === messageId);
        if (index < 0) {
            return { error: jsonResponse({ error: "not_found", message: "消息不存在" }, 404, cors) };
        }
        const message = messages[index];

        const withinWindow = Date.now() - (Number(message.at) || 0) <= CHAT_RECALL_WINDOW_MS;
        const canRecall = message.sender === login
            ? withinWindow
            : (isPlatformAdmin(env, login) || (conv.type === "group" && canManageGroup(env, conv, login)));

        if (!canRecall) {
            return { error: jsonResponse({ error: "forbidden", message: "超过 2 分钟的消息不能撤回" }, 403, cors) };
        }

        /* 1.7.3：还没人收款的转账不能撤回，否则钱会卡在消息里 */
        if (message.type === "transfer" && message.transfer && message.transfer.status === "pending") {
            return {
                error: jsonResponse(
                    { error: "transfer_pending", message: "未收款的转账不能撤回，请先点「退回转账」" },
                    400,
                    cors
                )
            };
        }

        messages[index] = {
            ...message,
            recalled: true,
            text: "",
            media: null,
            card: null,
            mentions: [],
            replyTo: null,
            recalledAt: Date.now()
        };
        await saveChatMessages(env, id, messages);

        if (conv.lastMessage && conv.lastMessage.id === messageId) {
            conv.lastMessage = messages[index];
            await saveConversation(env, conv);
        }

        const record = await loadChatUser(env, login);
        const view = conversationView(env, conv, chatEntry(record, id), messages, login, accounts);
        return { view, targets: conversationTargets(conv, accounts) };
    });

    if (result.error) {
        return result.error;
    }

    await notifyChat(env, result.targets, {
        type: "message:recall",
        conversation: result.view,
        messageId,
        by: login
    });
    return jsonResponse({ ok: true, conversation: id, messageId, recalled: true }, 200, cors);
}

async function handleChatForward(request, env, cors, messageId) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const accounts = await loadAccounts(env);
    const url = new URL(request.url);
    const sourceId = chatConversationId(url.searchParams.get("conversation"));
    const body = plainObject(await readJsonBody(request));
    const targets = Array.isArray(body.targets)
        ? Array.from(new Set(body.targets.map((item) => chatConversationId(item)).filter(Boolean))).slice(0, 9)
        : [];

    if (!sourceId) {
        return jsonResponse({ error: "bad_request", message: "缺少 conversation" }, 400, cors);
    }
    if (!targets.length) {
        return jsonResponse({ error: "bad_request", message: "请选择要转发到的会话" }, 400, cors);
    }

    const result = await withStoreLock(async () => {
        const loadedSource = await loadConversationFor(env, sourceId, login, cors);
        if (loadedSource.error) {
            return { error: loadedSource.error };
        }
        const sourceMessages = await readChatMessages(env, sourceId);
        const source = sourceMessages.find((item) => item.id === messageId);
        if (!source || source.recalled) {
            return { error: jsonResponse({ error: "not_found", message: "要转发的消息不存在或已撤回" }, 404, cors) };
        }

        const delivered = [];
        for (const targetId of targets) {
            const loaded = await loadConversationFor(env, targetId, login, cors);
            if (loaded.error) {
                continue;
            }
            const conv = loaded.conv;
            const at = Date.now();
            const decorative = source.type === "redpacket" || source.type === "transfer";
            const message = {
                id: randomCode(9),
                conversation: conv.id,
                sender: login,
                senderName: chatMemberAlias(conv, accounts, login),
                type: source.type === "system" || decorative ? "text" : source.type,
                text: decorative ? messagePreview(source) : source.text,
                media: decorative ? null : (source.media || null),
                card: decorative ? null : (source.card || null),
                uno: decorative ? null : (source.uno || null),
                replyTo: null,
                mentions: [],
                forwarded: true,
                forwardedFrom: source.senderName || "",
                at,
                time: shanghaiTimestamp(at)
            };
            await appendMessage(env, conv, message);
            await saveConversation(env, conv);
            if (conv.type === "direct") {
                for (const member of conv.members) {
                    await ensureConversationEntry(env, member, conv.id);
                }
            }
            delivered.push({
                conversation: conv.id,
                targets: conversationTargets(conv, accounts),
                message
            });
        }

        return { delivered };
    });

    if (result.error) {
        return result.error;
    }

    for (const item of result.delivered) {
        await notifyChat(env, item.targets, {
            type: "message",
            conversation: item.conversation,
            message: messageView(item.message)
        });
    }

    return jsonResponse({
        ok: true,
        count: result.delivered.length,
        messages: result.delivered.map((item) => ({ conversation: item.conversation, message: messageView(item.message) }))
    }, 201, cors);
}

/* ───────── 3.2.0：聊天记录分享 ─────────
   把选中的消息（最多 50 条）做成只读快照，生成 chat-record.html?id=rec_xxx。
   链接是公开的（拿到链接即可查看），所以页面会提示谨慎分享；作者可以删除。 */

function chatRecordSnapshot(message) {
    return {
        id: message.id,
        senderName: message.senderName || message.sender || "",
        type: message.type || "text",
        text: message.type === "text" ? String(message.text || "") : "",
        summary: messagePreview(message).slice(0, 200),
        card: message.card || null,
        media: message.media
            ? {
                name: String(message.media.name || ""),
                type: String(message.media.type || ""),
                size: Number(message.media.size) || 0
            }
            : null,
        at: Number(message.at) || 0,
        time: message.time || ""
    };
}

function chatRecordView(record, login) {
    const view = {
        id: record.id,
        title: record.title,
        ownerName: record.ownerName,
        conversationName: record.conversationName,
        conversationType: record.conversationType,
        count: record.count,
        messages: Array.isArray(record.messages) ? record.messages : [],
        at: record.at,
        time: record.time,
        mine: Boolean(login && record.owner === login)
    };
    return view;
}

async function handleChatRecordCreate(request, env, cors, id) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }
    const login = session.payload.sub;
    const body = plainObject(await readJsonBody(request));
    const messageIds = Array.isArray(body.messageIds)
        ? Array.from(new Set(body.messageIds.map((item) => String(item || "").trim()).filter((item) => CHAT_MESSAGE_ID_PATTERN.test(item)))).slice(0, CHAT_RECORD_MAX_MESSAGES)
        : [];
    const title = String(body.title || "").trim().slice(0, CHAT_RECORD_TITLE_MAX);

    if (!messageIds.length) {
        return jsonResponse({ error: "bad_request", message: "请至少选择一条消息" }, 400, cors);
    }

    const result = await withStoreLock(async () => {
        const loaded = await loadConversationFor(env, id, login, cors);
        if (loaded.error) {
            return { error: loaded.error };
        }
        const conv = loaded.conv;
        const accounts = await loadAccounts(env);
        const me = await loadChatUser(env, login);
        const messages = visibleChatMessages(await readChatMessages(env, conv.id), chatEntry(me, conv.id));
        const byId = new Map(messages.map((message) => [message.id, message]));
        const selected = [];
        for (const messageId of messageIds) {
            const message = byId.get(messageId);
            if (message && !message.recalled && !message.system) {
                selected.push(message);
            }
        }
        if (!selected.length) {
            return { error: jsonResponse({ error: "not_found", message: "选中的消息已经不存在" }, 404, cors) };
        }
        selected.sort((left, right) => (Number(left.at) || 0) - (Number(right.at) || 0));
        const peer = conv.type === "direct"
            ? (conv.members || []).find((item) => item !== login) || ""
            : "";
        const conversationName = conv.type === "direct"
            ? (peer ? chatDisplayName(accounts, peer) : "单聊")
            : String(conv.name || "群聊");
        const ownerName = chatDisplayName(accounts, login);
        const at = Date.now();
        const recordId = `rec_${randomCode(9).replace(/[^A-Za-z0-9_-]/g, "")}`;
        const record = {
            id: recordId,
            title: title || `${conversationName}的聊天记录`,
            owner: login,
            ownerName,
            conversation: conv.id,
            conversationName,
            conversationType: conv.type,
            count: selected.length,
            messages: selected.map(chatRecordSnapshot),
            at,
            time: shanghaiTimestamp(at)
        };
        await env.ACCOUNTS_KV.put(chatRecordKey(recordId), JSON.stringify(record));
        return { record };
    });

    if (result.error) {
        return result.error;
    }
    const url = `${socialBase(env, new URL(request.url).origin)}/chat-record.html?id=${encodeURIComponent(result.record.id)}`;
    return jsonResponse({
        ok: true,
        record: chatRecordView(result.record, login),
        url
    }, 201, cors);
}

async function handleChatRecordGet(request, env, cors, id) {
    if (!CHAT_RECORD_ID_PATTERN.test(id)) {
        return jsonResponse({ error: "bad_request", message: "聊天记录 id 不合法" }, 400, cors);
    }
    const record = plainObject(await env.ACCOUNTS_KV.get(chatRecordKey(id), "json"));
    if (!record.id) {
        return jsonResponse({ error: "not_found", message: "聊天记录不存在或已被删除" }, 404, cors);
    }
    const login = await optionalLogin(request, env);
    return jsonResponse({ ok: true, record: chatRecordView(record, login) }, 200, cors);
}

async function handleChatRecordDelete(request, env, cors, id) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    if (!CHAT_RECORD_ID_PATTERN.test(id)) {
        return jsonResponse({ error: "bad_request", message: "聊天记录 id 不合法" }, 400, cors);
    }
    const login = session.payload.sub;
    const record = plainObject(await env.ACCOUNTS_KV.get(chatRecordKey(id), "json"));
    if (!record.id) {
        return jsonResponse({ error: "not_found", message: "聊天记录不存在或已被删除" }, 404, cors);
    }
    if (record.owner !== login && !isPlatformAdmin(env, login)) {
        return jsonResponse({ error: "forbidden", message: "只有分享者或站主可以删除这条聊天记录" }, 403, cors);
    }
    await env.ACCOUNTS_KV.delete(chatRecordKey(id));
    return jsonResponse({ ok: true, removed: id }, 200, cors);
}

async function handleChatDeleteMessage(request, env, cors, messageId, adminOnly) {
    const session = adminOnly
        ? await requireAdmin(request, env, cors)
        : await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const accounts = await loadAccounts(env);
    const url = new URL(request.url);
    const id = chatConversationId(url.searchParams.get("conversation"));

    if (!id) {
        return jsonResponse({ error: "bad_request", message: "缺少 conversation" }, 400, cors);
    }

    const result = await withStoreLock(async () => {
        const loaded = await loadConversationFor(env, id, login, cors);
        if (loaded.error) {
            return { error: loaded.error };
        }
        const conv = loaded.conv;
        const messages = await readChatMessages(env, id);
        const message = messages.find((item) => item.id === messageId);
        if (!message) {
            return { error: jsonResponse({ error: "not_found", message: "消息不存在" }, 404, cors) };
        }

        const allowed = isPlatformAdmin(env, login)
            || (conv.type === "group" && canManageGroup(env, conv, login))
            || (conv.type === "direct" && message.sender === login);

        if (!allowed) {
            return { error: jsonResponse({ error: "forbidden", message: "没有删除这条消息的权限" }, 403, cors) };
        }

        /* 1.7.3：转账消息删掉后钱就找不回来了，必须先退回 */
        if (message.type === "transfer" && message.transfer && message.transfer.status === "pending") {
            return {
                error: jsonResponse(
                    { error: "transfer_pending", message: "未收款的转账不能删除，请先点「退回转账」" },
                    400,
                    cors
                )
            };
        }

        const kept = messages.filter((item) => item.id !== messageId);
        await saveChatMessages(env, id, kept);

        if (conv.lastMessage && conv.lastMessage.id === messageId) {
            conv.lastMessage = kept.length ? kept[kept.length - 1] : null;
            await saveConversation(env, conv);
        }

        return { targets: conversationTargets(conv, accounts) };
    });

    if (result.error) {
        return result.error;
    }

    await notifyChat(env, result.targets, { type: "message:delete", conversation: id, messageId });
    return jsonResponse({ ok: true, conversation: id, messageId, deleted: true }, 200, cors);
}

async function handleChatSearch(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const accounts = await loadAccounts(env);
    const url = new URL(request.url);
    const query = String(url.searchParams.get("q") || "").trim();
    const only = chatConversationId(url.searchParams.get("conversation"));

    if (!query) {
        return jsonResponse({ error: "bad_request", message: "请输入要搜索的内容" }, 400, cors);
    }
    if (query.length > 50) {
        return jsonResponse({ error: "bad_request", message: "搜索内容最长 50 个字符" }, 400, cors);
    }

    const results = await withStoreLock(async () => {
        const record = await loadChatUser(env, login);
        const ids = only ? [only] : record.conversations.map((item) => item.id);
        const needle = query.toLowerCase();
        const output = [];

        for (const id of ids) {
            if (!chatConversationId(id)) {
                continue;
            }
            const conv = await readConversation(env, id);
            if (!conv || !chatMemberOf(conv, login)) {
                continue;
            }
            const entry = chatEntry(record, id);
            const messages = visibleChatMessages(await readChatMessages(env, id), entry);
            const name = conv.type === "direct"
                ? chatDisplayName(accounts, (conv.members || []).find((item) => item !== login))
                : conv.name;

            for (const message of messages) {
                if (message.recalled || message.system) {
                    continue;
                }
                const haystack = `${message.text || ""} ${message.media && message.media.name ? message.media.name : ""} ${message.card ? `${message.card.title || ""} ${message.card.description || ""}` : ""}`.toLowerCase();
                if (!haystack.includes(needle)) {
                    continue;
                }
                output.push({
                    conversation: id,
                    conversationName: name,
                    conversationType: conv.type,
                    message: messageView(message)
                });
            }
        }

        output.sort((left, right) => right.message.at - left.message.at);
        return output.slice(0, CHAT_SEARCH_LIMIT);
    });

    return jsonResponse({ ok: true, query, count: results.length, results }, 200, cors);
}

async function handleChatUsers(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const accounts = await ensureAccountUids(env);
    const url = new URL(request.url);
    const query = String(url.searchParams.get("q") || "").trim().toLowerCase();
    const record = await readChatUser(env, login);
    const output = [];

    for (const [name, account] of Object.entries(accounts)) {
        if (name === login) {
            continue;
        }
        const username = String(account && account.username || name);
        const uid = Number(account && account.uid) || 0;
        const uidText = uid ? String(uid) : "";
        if (query
            && !name.toLowerCase().includes(query)
            && !username.toLowerCase().includes(query)
            && !(uidText && uidText.includes(query))) {
            continue;
        }
        output.push({
            login: name,
            uid,
            username,
            friend: record.friends.some((item) => item.login === name),
            blocked: record.blocked.includes(name),
            incoming: record.incoming.some((item) => item.from === name),
            outgoing: record.outgoing.some((item) => item.to === name)
        });
    }

    output.sort((left, right) => {
        const exactLeft = String(left.uid) === query ? 1 : 0;
        const exactRight = String(right.uid) === query ? 1 : 0;
        return exactRight - exactLeft
            || Number(right.friend) - Number(left.friend)
            || left.login.localeCompare(right.login);
    });
    return jsonResponse({ ok: true, query, users: output.slice(0, 30) }, 200, cors);
}

/* 1.0.0：按 UID 精确查号 */
async function handleChatUserByUid(request, env, cors, uid) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const accounts = await ensureAccountUids(env);
    const target = findLoginByUid(accounts, uid);
    if (!target) {
        return jsonResponse({ error: "not_found", message: `没有 UID 为 ${uid} 的账户` }, 404, cors);
    }
    const account = accounts[target];
    const record = await readChatUser(env, login);

    return jsonResponse({
        ok: true,
        user: {
            login: target,
            uid: Number(account.uid) || 0,
            username: chatDisplayName(accounts, target),
            me: target === login,
            friend: record.friends.some((item) => item.login === target),
            blocked: record.blocked.includes(target),
            incoming: record.incoming.some((item) => item.from === target),
            outgoing: record.outgoing.some((item) => item.to === target)
        }
    }, 200, cors);
}

async function handleChatContacts(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const accounts = await loadAccounts(env);
    const record = await loadChatUser(env, login);
    const withName = (entry) => ({ ...entry, username: chatDisplayName(accounts, entry.login || entry.from || entry.to) });

    return jsonResponse({
        ok: true,
        me: { login, username: chatDisplayName(accounts, login) },
        friends: record.friends.map((item) => withName({ login: item.login, since: item.since || "" })),
        blocked: record.blocked.map((item) => withName({ login: item })),
        incoming: record.incoming.map((item) => ({
            id: item.id,
            from: item.from,
            username: chatDisplayName(accounts, item.from),
            note: item.note || "",
            time: item.time || ""
        })),
        outgoing: record.outgoing.map((item) => ({
            id: item.id,
            to: item.to,
            username: chatDisplayName(accounts, item.to),
            note: item.note || "",
            time: item.time || ""
        }))
    }, 200, cors);
}

async function handleChatFriendRequest(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const accounts = await loadAccounts(env);
    const body = plainObject(await readJsonBody(request));
    const target = String(body.login || "").trim();
    const note = String(body.note || "").trim().slice(0, CHAT_NOTE_MAX);

    if (!target || target === login) {
        return jsonResponse({ error: "bad_request", message: "请选择要添加的用户" }, 400, cors);
    }
    if (!accounts[target]) {
        return jsonResponse({ error: "not_found", message: "用户不存在" }, 404, cors);
    }

    const result = await withStoreLock(async () => {
        await ensurePublicGroups(env);
        const mine = await readChatUser(env, login);
        const theirs = await readChatUser(env, target);

        if (mine.friends.some((item) => item.login === target)) {
            return { error: jsonResponse({ error: "already_friends", message: "你们已经是好友了" }, 409, cors) };
        }
        if (mine.blocked.includes(target) || theirs.blocked.includes(login)) {
            return { error: jsonResponse({ error: "blocked", message: "对方或你已把对方拉黑" }, 403, cors) };
        }

        const reciprocal = theirs.incoming.find((item) => item.from === login);
        if (reciprocal) {
            theirs.incoming = theirs.incoming.filter((item) => item.id !== reciprocal.id);
            mine.outgoing = mine.outgoing.filter((item) => item.to !== target);
            const now = shanghaiTimestamp();
            mine.friends.push({ login: target, since: now });
            theirs.friends.push({ login, since: now });
            await saveChatUser(env, login, mine);
            await saveChatUser(env, target, theirs);
            const conv = await ensureDirectConversation(env, login, target);
            const record = await loadChatUser(env, login);
            const messages = await readChatMessages(env, conv.id);
            return {
                accepted: true,
                view: conversationView(env, conv, chatEntry(record, conv.id), messages, login, accounts)
            };
        }

        const existing = mine.outgoing.find((item) => item.to === target);
        if (existing) {
            return { error: jsonResponse({ error: "already_requested", message: "已经发送过好友申请" }, 409, cors) };
        }

        const request = {
            id: `fr_${randomCode(6)}`,
            from: login,
            to: target,
            note,
            at: Date.now(),
            time: shanghaiTimestamp()
        };
        mine.outgoing.push(request);
        theirs.incoming.push(request);
        await saveChatUser(env, login, mine);
        await saveChatUser(env, target, theirs);
        return { request };
    });

    if (result.error) {
        return result.error;
    }

    if (result.accepted) {
        await notifyChat(env, [target], { type: "friend:accept", login, conversation: result.view });
        return jsonResponse({ ok: true, accepted: true, conversation: result.view }, 200, cors);
    }

    await notifyChat(env, [target], {
        type: "friend:request",
        request: { id: result.request.id, from: login, username: chatDisplayName(accounts, login), note, time: result.request.time }
    });
    return jsonResponse({ ok: true, accepted: false, request: result.request }, 201, cors);
}

async function handleChatFriendDecision(request, env, cors, requestId, action) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const accounts = await loadAccounts(env);
    const accept = action === "accept";

    const result = await withStoreLock(async () => {
        const mine = await readChatUser(env, login);
        const incoming = mine.incoming.find((item) => item.id === requestId);
        if (!incoming) {
            return { error: jsonResponse({ error: "not_found", message: "好友申请不存在或已处理" }, 404, cors) };
        }
        if (!accounts[incoming.from]) {
            return { error: jsonResponse({ error: "not_found", message: "申请人账户已不存在" }, 404, cors) };
        }

        mine.incoming = mine.incoming.filter((item) => item.id !== requestId);
        const theirs = await readChatUser(env, incoming.from);
        theirs.outgoing = theirs.outgoing.filter((item) => item.id !== requestId);

        let view = null;
        if (accept) {
            const now = shanghaiTimestamp();
            if (!mine.friends.some((item) => item.login === incoming.from)) {
                mine.friends.push({ login: incoming.from, since: now });
            }
            if (!theirs.friends.some((item) => item.login === login)) {
                theirs.friends.push({ login, since: now });
            }
            await saveChatUser(env, login, mine);
            await saveChatUser(env, incoming.from, theirs);
            const conv = await ensureDirectConversation(env, login, incoming.from);
            const record = await loadChatUser(env, login);
            const messages = await readChatMessages(env, conv.id);
            view = conversationView(env, conv, chatEntry(record, conv.id), messages, login, accounts);
        } else {
            await saveChatUser(env, login, mine);
            await saveChatUser(env, incoming.from, theirs);
        }

        return { accepted: accept, peer: incoming.from, view };
    });

    if (result.error) {
        return result.error;
    }

    await notifyChat(env, [result.peer], {
        type: accept ? "friend:accept" : "friend:decline",
        login,
        conversation: result.view
    });
    return jsonResponse({
        ok: true,
        accepted: result.accepted,
        login: result.peer,
        conversation: result.view
    }, 200, cors);
}

async function handleChatRemoveFriend(request, env, cors, target) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const result = await withStoreLock(async () => {
        const mine = await readChatUser(env, login);
        const theirs = await readChatUser(env, target);
        const had = mine.friends.some((item) => item.login === target);
        if (!had) {
            return { error: jsonResponse({ error: "not_found", message: "对方不是你的好友" }, 404, cors) };
        }
        mine.friends = mine.friends.filter((item) => item.login !== target);
        theirs.friends = theirs.friends.filter((item) => item.login !== login);
        await saveChatUser(env, login, mine);
        await saveChatUser(env, target, theirs);
        return { ok: true };
    });

    if (result.error) {
        return result.error;
    }

    await notifyChat(env, [target], { type: "friend:remove", login });
    return jsonResponse({ ok: true, login: target, removed: true }, 200, cors);
}

async function handleChatBlock(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const accounts = await loadAccounts(env);
    const body = plainObject(await readJsonBody(request));
    const target = String(body.login || "").trim();

    if (!target || target === login) {
        return jsonResponse({ error: "bad_request", message: "请选择要拉黑的用户" }, 400, cors);
    }
    if (!accounts[target]) {
        return jsonResponse({ error: "not_found", message: "用户不存在" }, 404, cors);
    }

    await withStoreLock(async () => {
        const mine = await readChatUser(env, login);
        const theirs = await readChatUser(env, target);
        if (!mine.blocked.includes(target)) {
            mine.blocked.push(target);
        }
        mine.friends = mine.friends.filter((item) => item.login !== target);
        theirs.friends = theirs.friends.filter((item) => item.login !== login);
        await saveChatUser(env, login, mine);
        await saveChatUser(env, target, theirs);
    });

    return jsonResponse({ ok: true, login: target, blocked: true }, 200, cors);
}

async function handleChatUnblock(request, env, cors, target) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const result = await withStoreLock(async () => {
        const mine = await readChatUser(env, login);
        if (!mine.blocked.includes(target)) {
            return { error: jsonResponse({ error: "not_found", message: "对方不在黑名单里" }, 404, cors) };
        }
        mine.blocked = mine.blocked.filter((item) => item !== target);
        await saveChatUser(env, login, mine);
        return { ok: true };
    });

    if (result.error) {
        return result.error;
    }

    return jsonResponse({ ok: true, login: target, blocked: false }, 200, cors);
}

async function handleChatMediaUpload(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const accounts = await loadAccounts(env);
    if (!accounts[login]) {
        return jsonResponse({ error: "not_found", message: "账户不存在" }, 404, cors);
    }

    const declared = Number(request.headers.get("content-length") || 0);
    if (declared > CHAT_MEDIA_AUDIO_MAX_BYTES) {
        return jsonResponse({ error: "payload_too_large", message: "音乐不能超过 20 MB（其它文件 4 MB）" }, 413, cors);
    }

    let body;
    try {
        body = await request.arrayBuffer();
    } catch (error) {
        return jsonResponse({ error: "bad_request", message: "读取文件失败" }, 400, cors);
    }

    if (!body || !body.byteLength) {
        return jsonResponse({ error: "bad_request", message: "文件是空的" }, 400, cors);
    }

    const rawName = String(request.headers.get("x-file-name") || "file");
    let name = "file";
    try {
        name = decodeURIComponent(rawName);
    } catch (error) {
        name = rawName;
    }
    name = name.replace(/[\r\n]+/g, " ").slice(0, 100) || "file";

    const declaredType = String(request.headers.get("content-type") || "application/octet-stream").split(";")[0].trim().toLowerCase();
    // 1.2.0：不再原样保存客户端声明的类型，避免 text/html / image/svg+xml 变成同源 XSS
    // 1.8.0：audio/* 会保留为音频类型，供 <audio> 直接播放
    const type = storedChatMediaType(declaredType, name);
    const isAudio = isChatAudioType(type);
    const maxBytes = isAudio ? CHAT_MEDIA_AUDIO_MAX_BYTES : CHAT_MEDIA_MAX_BYTES;
    if (body.byteLength > maxBytes) {
        return jsonResponse({
            error: "payload_too_large",
            message: isAudio ? "音乐不能超过 20 MB" : "文件不能超过 4 MB"
        }, 413, cors);
    }

    const id = randomCode(9);
    const at = Date.now();
    const expiresAt = at + CHAT_MEDIA_TTL_SECONDS * 1000;

    await env.ACCOUNTS_KV.put(chatMediaKey(id), body, { expirationTtl: CHAT_MEDIA_TTL_SECONDS });
    await env.ACCOUNTS_KV.put(chatMediaMetaKey(id), JSON.stringify({
        id,
        name,
        type,
        size: body.byteLength,
        uploader: login,
        at,
        expiresAt
    }), { expirationTtl: CHAT_MEDIA_TTL_SECONDS });

    return jsonResponse({
        ok: true,
        media: { id, name, type, size: body.byteLength, expiresAt, ttlSeconds: CHAT_MEDIA_TTL_SECONDS }
    }, 201, cors);
}

async function requireSessionOrToken(request, env, cors) {
    const header = request.headers.get("Authorization") || "";
    if (header.toLowerCase().startsWith("bearer ")) {
        return await requireSession(request, env, cors);
    }
    const url = new URL(request.url);
    const token = String(url.searchParams.get("token") || "");
    if (!token) {
        return await requireSession(request, env, cors);
    }
    const payload = await verifyToken(token, env.SIGNING_SECRET);
    if (!payload) {
        return { error: jsonResponse({ error: "unauthorized", message: "token 无效或已过期" }, 401, cors) };
    }
    return { payload };
}

async function handleChatMediaGet(request, env, cors, id) {
    const session = await requireSessionOrToken(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const meta = plainObject(await env.ACCOUNTS_KV.get(chatMediaMetaKey(id), "json"));
    if (!meta.id) {
        return jsonResponse({
            error: "media_expired",
            message: "图片或文件已过期（上传后 14 天自动删除）"
        }, 410, cors);
    }

    const body = await env.ACCOUNTS_KV.get(chatMediaKey(id), "arrayBuffer");
    if (!body) {
        return jsonResponse({ error: "media_expired", message: "图片或文件已过期" }, 410, cors);
    }

    const storedType = String(meta.type || "").toLowerCase();
    const image = CHAT_MEDIA_INLINE_TYPES.has(storedType);
    /* 1.8.0：老文件可能被存成 octet-stream，按扩展名补出音频类型，让 <audio> 还能播 */
    const audioType = isChatAudioType(storedType) ? storedType : chatAudioMimeForName(meta.name);
    const inline = image || Boolean(audioType);
    const contentType = image ? storedType : (audioType || "application/octet-stream");

    return new Response(body, {
        status: 200,
        headers: {
            ...cors,
            "content-type": contentType,
            "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(meta.name || "file")}`,
            "x-content-type-options": "nosniff",
            "content-security-policy": "default-src 'none'; sandbox",
            "cache-control": "private, max-age=120"
        }
    });
}

async function handleChatAdminConversations(request, env, cors) {
    const session = await requireAdmin(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const accounts = await loadAccounts(env);
    const url = new URL(request.url);
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 200, 1), 500);

    const conversations = await withStoreLock(async () => {
        await ensurePublicGroups(env);
        const index = await readChatIndex(env);
        const output = [];

        for (const id of index.slice(-limit).reverse()) {
            const conv = await readConversation(env, id);
            if (!conv) {
                continue;
            }
            const messages = await readChatMessages(env, id);
            output.push({
                ...conversationView(env, conv, null, messages, session.payload.sub, accounts),
                members: conv.public ? Object.keys(accounts) : conv.members.slice(),
                messageCount: messages.length
            });
        }

        return output;
    });

    return jsonResponse({ ok: true, count: conversations.length, conversations }, 200, cors);
}

async function handleChatAdminPublicGroups(request, env, cors) {
    const session = await requireAdmin(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const accounts = await loadAccounts(env);
    const groups = await withStoreLock(async () => {
        await ensurePublicGroups(env);
        const defined = await readPublicGroups(env);
        const output = [];
        for (const group of defined) {
            const conv = await readConversation(env, group.id);
            if (!conv) {
                continue;
            }
            const messages = await readChatMessages(env, group.id);
            output.push({
                ...conversationView(env, conv, null, messages, session.payload.sub, accounts),
                description: group.description || "",
                messageCount: messages.length
            });
        }
        return output;
    });

    return jsonResponse({ ok: true, count: groups.length, groups }, 200, cors);
}

async function handleChatAdminCreatePublicGroup(request, env, cors) {
    const session = await requireAdmin(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const body = plainObject(await readJsonBody(request));
    let name;
    try {
        name = normalizeGroupName(body.name);
    } catch (error) {
        return jsonResponse({ error: error.code || "bad_request", message: error.message }, error.status || 400, cors);
    }
    const description = String(body.description ?? "").replace(/\s+/g, " ").trim();
    if (description.length > CHAT_PUBLIC_DESCRIPTION_MAX) {
        return jsonResponse({ error: "bad_request", message: `频道简介最长 ${CHAT_PUBLIC_DESCRIPTION_MAX} 个字符` }, 400, cors);
    }
    const requestedId = String(body.id ?? "").trim();
    if (requestedId && !CHAT_PUBLIC_ID_PATTERN.test(requestedId)) {
        return jsonResponse({ error: "bad_request", message: "频道 id 只能是小写字母、数字、- 和 _（2-40 位）" }, 400, cors);
    }

    const accounts = await loadAccounts(env);
    const result = await withStoreLock(async () => {
        await ensurePublicGroups(env);
        const groups = await readPublicGroups(env);
        let id = requestedId || `ch_${randomCode(9).toLowerCase()}`;
        if (groups.some((item) => item.id === id) || await readConversation(env, id)) {
            if (requestedId) {
                return { error: jsonResponse({ error: "conflict", message: `频道 id ${id} 已被占用` }, 409, cors) };
            }
            id = `ch_${randomCode(11).toLowerCase()}`;
        }

        const createdAt = shanghaiTimestamp();
        groups.push({ id, name, description, createdAt });
        await savePublicGroups(env, groups);

        const conv = {
            id,
            type: "group",
            name,
            description,
            public: true,
            owner: adminLogin(env),
            admins: [],
            members: [],
            aliases: {},
            announcement: null,
            createdAt,
            updatedAt: createdAt,
            lastMessage: null
        };
        await saveConversation(env, conv);
        await addToChatIndex(env, id);
        await appendSystemMessage(env, conv, `站主创建了公共频道「${name}」`);
        await saveConversation(env, conv);

        const messages = await readChatMessages(env, id);
        return {
            targets: Object.keys(accounts),
            view: {
                ...conversationView(env, conv, null, messages, session.payload.sub, accounts),
                description,
                messageCount: messages.length
            }
        };
    });

    if (result.error) {
        return result.error;
    }

    await notifyChat(env, result.targets, { type: "conversation:new", conversation: result.view });
    return jsonResponse({ ok: true, group: result.view }, 201, cors);
}

async function handleChatAdminUpdatePublicGroup(request, env, cors, id) {
    const session = await requireAdmin(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const body = plainObject(await readJsonBody(request));
    const accounts = await loadAccounts(env);

    const result = await withStoreLock(async () => {
        await ensurePublicGroups(env);
        const groups = await readPublicGroups(env);
        const index = groups.findIndex((item) => item.id === id);
        if (index < 0) {
            return { error: jsonResponse({ error: "not_found", message: "公共频道不存在" }, 404, cors) };
        }
        const conv = await readConversation(env, id);
        if (!conv) {
            return { error: jsonResponse({ error: "not_found", message: "公共频道不存在" }, 404, cors) };
        }

        let name = groups[index].name;
        if (body.name !== undefined) {
            try {
                name = normalizeGroupName(body.name);
            } catch (error) {
                return { error: jsonResponse({ error: error.code || "bad_request", message: error.message }, error.status || 400, cors) };
            }
        }
        let description = groups[index].description || "";
        if (body.description !== undefined) {
            description = String(body.description ?? "").replace(/\s+/g, " ").trim();
            if (description.length > CHAT_PUBLIC_DESCRIPTION_MAX) {
                return {
                    error: jsonResponse(
                        { error: "bad_request", message: `频道简介最长 ${CHAT_PUBLIC_DESCRIPTION_MAX} 个字符` },
                        400,
                        cors
                    )
                };
            }
        }

        const before = groups[index].name;
        groups[index] = { ...groups[index], name, description };
        await savePublicGroups(env, groups);

        const renamed = conv.name !== name;
        conv.name = name;
        conv.description = description;
        conv.public = true;
        if (renamed) {
            await appendSystemMessage(env, conv, `站主把频道名称从「${before}」改成了「${name}」`);
        }
        await saveConversation(env, conv);

        const messages = await readChatMessages(env, id);
        return {
            targets: Object.keys(accounts),
            renamed,
            view: {
                ...conversationView(env, conv, null, messages, session.payload.sub, accounts),
                description,
                messageCount: messages.length
            }
        };
    });

    if (result.error) {
        return result.error;
    }

    await notifyChat(env, result.targets, { type: "conversation:update", conversation: result.view });
    return jsonResponse({ ok: true, group: result.view }, 200, cors);
}

async function handleChatAdminDeletePublicGroup(request, env, cors, id) {
    const session = await requireAdmin(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const accounts = await loadAccounts(env);
    const result = await withStoreLock(async () => {
        await ensurePublicGroups(env);
        const groups = await readPublicGroups(env);
        const target = groups.find((item) => item.id === id);
        if (!target) {
            return { error: jsonResponse({ error: "not_found", message: "公共频道不存在" }, 404, cors) };
        }
        if (groups.length <= 1) {
            return { error: jsonResponse({ error: "bad_request", message: "至少需要保留一个公共频道" }, 400, cors) };
        }

        const conv = await readConversation(env, id);
        await savePublicGroups(env, groups.filter((item) => item.id !== id));
        if (conv) {
            await appendSystemMessage(env, conv, `站主解散了公共频道「${conv.name}」`);
            await saveConversation(env, conv);
            await deleteChatConversation(env, conv, Object.keys(accounts));
        }
        await removeFromChatIndex(env, id);
        return { targets: Object.keys(accounts), name: target.name };
    });

    if (result.error) {
        return result.error;
    }

    await notifyChat(env, result.targets, { type: "conversation:remove", conversation: id, by: session.payload.sub });
    return jsonResponse({ ok: true, conversation: id, name: result.name, deleted: true }, 200, cors);
}

async function handleChatAdminMessages(request, env, cors, id) {
    const session = await requireAdmin(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const conv = await readConversation(env, id);
    if (!conv) {
        return jsonResponse({ error: "not_found", message: "会话不存在" }, 404, cors);
    }

    const url = new URL(request.url);
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 100, 1), CHAT_MESSAGE_LIMIT);
    const messages = await readChatMessages(env, id);
    const accounts = await loadAccounts(env);

    return jsonResponse({
        ok: true,
        conversation: conversationView(env, conv, null, messages, session.payload.sub, accounts),
        members: conv.public ? Object.keys(accounts) : conv.members.slice(),
        messages: messages.slice(-limit).map(messageView)
    }, 200, cors);
}

async function handleChatAdminDeleteConversation(request, env, cors, id) {
    const session = await requireAdmin(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const result = await withStoreLock(async () => {
        const conv = await readConversation(env, id);
        if (!conv) {
            return { error: jsonResponse({ error: "not_found", message: "会话不存在" }, 404, cors) };
        }
        const accounts = await loadAccounts(env);
        const targets = conversationTargets(conv, accounts);
        if (conv.public) {
            /* 站主永久删除公共频道时，同时把它从频道定义里移除，否则下次还会被重建 */
            const groups = await readPublicGroups(env);
            if (groups.some((item) => item.id === id)) {
                await savePublicGroups(env, groups.filter((item) => item.id !== id));
            }
        } else {
            await appendSystemMessage(env, conv, "站主解散了这个会话");
            await saveConversation(env, conv);
        }
        await deleteChatConversation(env, conv, Object.keys(accounts));
        return { targets };
    });

    if (result.error) {
        return result.error;
    }

    await notifyChat(env, result.targets, { type: "conversation:remove", conversation: id, by: session.payload.sub });
    return jsonResponse({ ok: true, conversation: id, deleted: true }, 200, cors);
}

/* ───────────────── 1.0.0：群号 / 群二维码 / 按群号加入 ───────────────── */

function groupInviteLink(request, env, no) {
    return `${siteOrigin(request, env)}/chatroom.html?group=${encodeURIComponent(String(no || ""))}`;
}

function groupCard(request, env, conv, accounts, login) {
    return {
        id: conv.id,
        no: Number(conv.no) || 0,
        name: String(conv.name || "群聊"),
        owner: conv.owner || "",
        ownerName: conv.owner ? chatDisplayName(accounts, conv.owner) : "",
        memberCount: conv.public ? Object.keys(accounts).length : (conv.members || []).length,
        public: Boolean(conv.public),
        dissolved: Boolean(conv.dissolved),
        joined: chatMemberOf(conv, login),
        link: groupInviteLink(request, env, conv.no),
        announcement: conv.announcement ? conv.announcement.text : ""
    };
}

async function handleChatGroupLookup(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const url = new URL(request.url);
    const number = String(url.searchParams.get("number") || "").trim();
    const conv = await findGroupByNumber(env, number);
    if (!conv) {
        return jsonResponse({ error: "not_found", message: "没有这个群号" }, 404, cors);
    }
    const accounts = await loadAccounts(env);
    return jsonResponse({
        ok: true,
        group: groupCard(request, env, conv, accounts, session.payload.sub)
    }, 200, cors);
}

async function handleChatGroupJoinByNumber(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const body = await readOptionalBody(request);
    const number = String(body.number ?? new URL(request.url).searchParams.get("number") ?? "").trim();
    if (!number) {
        return jsonResponse({ error: "bad_request", message: "请填写群号" }, 400, cors);
    }

    const accounts = await loadAccounts(env);
    const result = await withStoreLock(async () => {
        const conv = await findGroupByNumber(env, number);
        if (!conv) {
            return { error: jsonResponse({ error: "not_found", message: "没有这个群号" }, 404, cors) };
        }
        if (chatGroupDissolved(conv)) {
            return { error: chatDissolvedResponse(cors) };
        }

        if (!chatMemberOf(conv, login)) {
            if (conv.public) {
                await ensureConversationEntry(env, login, conv.id);
            } else {
                if (conv.members.length >= CHAT_GROUP_MAX_MEMBERS) {
                    return { error: jsonResponse({ error: "bad_request", message: `群成员不能超过 ${CHAT_GROUP_MAX_MEMBERS} 人` }, 400, cors) };
                }
                conv.members.push(login);
                await appendSystemMessage(env, conv, `${chatDisplayName(accounts, login)} 通过群号加入了群聊`);
                await saveConversation(env, conv);
                await ensureConversationEntry(env, login, conv.id);
            }
        } else {
            await ensureConversationEntry(env, login, conv.id);
        }

        const record = await loadChatUser(env, login);
        const messages = await readChatMessages(env, conv.id);
        return {
            view: conversationView(env, conv, chatEntry(record, conv.id), messages, login, accounts),
            targets: conversationTargets(conv, accounts)
        };
    });

    if (result.error) {
        return result.error;
    }

    await notifyChat(env, result.targets, { type: "conversation:update", conversation: result.view });
    return jsonResponse({ ok: true, conversation: result.view, joined: true }, 200, cors);
}

/* ───────────────── 1.0.0：4 / 8 位数字建群邀请码 ───────────────── */

function chatInviteKey(code) {
    return `chat:invite:${code}`;
}

function chatInviteOwnerKey(login) {
    return `chat:invite-owner:${login}`;
}

function inviteDigitsOf(value) {
    const digits = Number(value) || 0;
    return digits === 4 || digits === 8 ? digits : 0;
}

function inviteCodeMatches(code) {
    const text = String(code || "").trim();
    if (CHAT_INVITE_PATTERN_4.test(text) || CHAT_INVITE_PATTERN_8.test(text)) {
        return text;
    }
    return "";
}

async function readInvite(env, code) {
    const invite = plainObject(await env.ACCOUNTS_KV.get(chatInviteKey(code), "json"));
    return invite.code ? invite : null;
}

async function saveInvite(env, invite) {
    await env.ACCOUNTS_KV.put(chatInviteKey(invite.code), JSON.stringify(invite), {
        expirationTtl: CHAT_INVITE_TTL_SECONDS
    });
}

function inviteView(invite, accounts) {
    const participants = (invite.participants || []).map((login) => ({
        login,
        uid: Number(accounts[login] && accounts[login].uid) || 0,
        username: chatDisplayName(accounts, login)
    }));
    return {
        code: invite.code,
        digits: invite.digits,
        name: invite.name || "",
        owner: invite.owner,
        ownerName: chatDisplayName(accounts, invite.owner),
        participants,
        count: participants.length,
        closed: Boolean(invite.closed),
        conversation: invite.conversation || "",
        createdAt: invite.createdAt || "",
        expiresAt: invite.expiresAt || 0
    };
}

async function closeInvite(env, invite, accounts) {
    const now = shanghaiTimestamp();
    const name = normalizeGroupName(invite.name || `群聊 ${invite.code}`);
    const members = Array.from(new Set([invite.owner, ...(invite.participants || [])].filter(Boolean)));

    const conv = {
        id: `g_${randomCode(9)}`,
        type: "group",
        name,
        no: await uniqueGroupNumber(env),
        public: false,
        owner: invite.owner,
        admins: [],
        members,
        aliases: {},
        announcement: null,
        createdAt: now,
        updatedAt: now,
        lastMessage: null
    };

    await saveConversation(env, conv);
    await addToChatIndex(env, conv.id);
    for (const member of members) {
        await ensureConversationEntry(env, member, conv.id);
    }

    const invited = members.filter((item) => item !== invite.owner);
    await appendSystemMessage(env, conv, `建群邀请「${invite.code}」结束，${members.length} 人组成了群聊`
        + (invited.length ? `（${invited.map((item) => chatDisplayName(accounts, item)).join("、")} 通过邀请码加入）` : ""));
    await saveConversation(env, conv);

    invite.closed = true;
    invite.closedAt = now;
    invite.conversation = conv.id;
    await saveInvite(env, invite);
    await env.ACCOUNTS_KV.delete(chatInviteOwnerKey(invite.owner));

    const record = await loadChatUser(env, invite.owner);
    const messages = await readChatMessages(env, conv.id);
    return {
        view: conversationView(env, conv, chatEntry(record, conv.id), messages, invite.owner, accounts),
        targets: conversationTargets(conv, accounts)
    };
}

async function handleChatInviteCreate(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const body = plainObject(await readJsonBody(request));
    const digits = inviteDigitsOf(body.digits === undefined ? 4 : body.digits);
    if (!digits) {
        return jsonResponse({ error: "bad_request", message: "邀请码只能是 4 位或 8 位数字" }, 400, cors);
    }

    let name = "";
    if (body.name !== undefined && String(body.name).trim()) {
        try {
            name = normalizeGroupName(body.name);
        } catch (error) {
            return jsonResponse({ error: error.code || "bad_request", message: error.message }, error.status || 400, cors);
        }
    }

    const accounts = await ensureAccountUids(env, [login]);
    const result = await withStoreLock(async () => {
        const previous = await env.ACCOUNTS_KV.get(chatInviteOwnerKey(login));
        if (previous) {
            const old = await readInvite(env, previous);
            if (old && !old.closed) {
                await env.ACCOUNTS_KV.delete(chatInviteKey(old.code));
            }
        }

        let code = "";
        for (let attempt = 0; attempt < 60; attempt += 1) {
            const candidate = randomDigits(digits);
            const taken = await readInvite(env, candidate);
            if (!taken) {
                code = candidate;
                break;
            }
        }
        if (!code) {
            return { error: jsonResponse({ error: "conflict", message: "邀请码分配失败，请重试" }, 409, cors) };
        }

        const createdAt = shanghaiTimestamp();
        const invite = {
            code,
            digits,
            owner: login,
            name,
            participants: [],
            createdAt,
            expiresAt: Date.now() + CHAT_INVITE_TTL_SECONDS * 1000,
            closed: false,
            conversation: ""
        };
        await saveInvite(env, invite);
        await env.ACCOUNTS_KV.put(chatInviteOwnerKey(login), code, {
            expirationTtl: CHAT_INVITE_TTL_SECONDS
        });
        return { invite };
    });

    if (result.error) {
        return result.error;
    }

    return jsonResponse({ ok: true, invite: inviteView(result.invite, accounts) }, 201, cors);
}

async function handleChatInviteCurrent(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const accounts = await ensureAccountUids(env, [login]);
    const code = await env.ACCOUNTS_KV.get(chatInviteOwnerKey(login));
    const invite = code ? await readInvite(env, code) : null;
    if (!invite || invite.closed) {
        return jsonResponse({ ok: true, invite: null }, 200, cors);
    }
    return jsonResponse({ ok: true, invite: inviteView(invite, accounts) }, 200, cors);
}

async function handleChatInviteDetail(request, env, cors, code) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const invite = await readInvite(env, code);
    if (!invite) {
        return jsonResponse({ error: "not_found", message: "邀请码不存在或已过期" }, 404, cors);
    }
    const accounts = await ensureAccountUids(env);
    return jsonResponse({ ok: true, invite: inviteView(invite, accounts) }, 200, cors);
}

async function handleChatInviteJoin(request, env, cors, code) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const accounts = await ensureAccountUids(env, [login]);
    const result = await withStoreLock(async () => {
        const invite = await readInvite(env, code);
        if (!invite) {
            return { error: jsonResponse({ error: "not_found", message: "邀请码不存在或已过期" }, 404, cors) };
        }
        if (invite.closed) {
            return {
                error: jsonResponse(
                    { error: "invite_closed", message: "邀请已结束，群聊已经建好了", conversation: invite.conversation },
                    409,
                    cors
                )
            };
        }
        if (invite.owner === login) {
            return { error: jsonResponse({ error: "bad_request", message: "这是你自己发起的邀请" }, 400, cors) };
        }
        if ((invite.participants || []).includes(login)) {
            return { invite };
        }
        if ((invite.participants || []).length >= CHAT_INVITE_MAX_PARTICIPANTS) {
            return { error: jsonResponse({ error: "bad_request", message: `最多 ${CHAT_INVITE_MAX_PARTICIPANTS} 人参加邀请` }, 400, cors) };
        }
        invite.participants.push(login);
        await saveInvite(env, invite);
        return { invite };
    });

    if (result.error) {
        return result.error;
    }

    const view = inviteView(result.invite, accounts);
    await notifyChat(env, [result.invite.owner], { type: "invite:update", invite: view });
    return jsonResponse({ ok: true, invite: view }, 200, cors);
}

async function handleChatInviteLeave(request, env, cors, code) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const accounts = await ensureAccountUids(env, [login]);
    const result = await withStoreLock(async () => {
        const invite = await readInvite(env, code);
        if (!invite) {
            return { error: jsonResponse({ error: "not_found", message: "邀请码不存在或已过期" }, 404, cors) };
        }
        invite.participants = (invite.participants || []).filter((item) => item !== login);
        await saveInvite(env, invite);
        return { invite };
    });

    if (result.error) {
        return result.error;
    }

    const view = inviteView(result.invite, accounts);
    await notifyChat(env, [result.invite.owner], { type: "invite:update", invite: view });
    return jsonResponse({ ok: true, invite: view, left: true }, 200, cors);
}

async function handleChatInviteClose(request, env, cors, code) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const body = await readOptionalBody(request);
    const accounts = await ensureAccountUids(env);

    if (body.name !== undefined && String(body.name).trim()) {
        try {
            normalizeGroupName(body.name);
        } catch (error) {
            return jsonResponse({ error: error.code || "bad_request", message: error.message }, error.status || 400, cors);
        }
    }

    const result = await withStoreLock(async () => {
        const invite = await readInvite(env, code);
        if (!invite) {
            return { error: jsonResponse({ error: "not_found", message: "邀请码不存在或已过期" }, 404, cors) };
        }
        if (invite.owner !== login) {
            return { error: jsonResponse({ error: "forbidden", message: "只有发起人可以结束邀请" }, 403, cors) };
        }
        if (invite.closed) {
            return {
                error: jsonResponse(
                    { error: "invite_closed", message: "邀请已经结束了", conversation: invite.conversation },
                    409,
                    cors
                )
            };
        }
        if (body.name !== undefined && String(body.name).trim()) {
            invite.name = String(body.name).trim();
        }
        if (!(invite.participants || []).length && !invite.name) {
            return {
                error: jsonResponse(
                    { error: "no_participants", message: "还没有人加入邀请，先让大家输入邀请码吧" },
                    400,
                    cors
                )
            };
        }
        const closed = await closeInvite(env, invite, accounts);
        return closed;
    });

    if (result.error) {
        return result.error;
    }

    await notifyChat(env, result.targets, { type: "conversation:new", conversation: result.view });
    const invite = await readInvite(env, code);
    const participants = (invite && invite.participants ? invite.participants : [])
        .filter((item) => item !== login);
    if (participants.length) {
        await notifyChat(env, participants, { type: "invite:closed", invite: inviteView(invite, accounts) });
    }

    return jsonResponse({ ok: true, conversation: result.view, invite: inviteView(invite, accounts) }, 201, cors);
}

async function handleChatInviteCancel(request, env, cors, code) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const accounts = await ensureAccountUids(env, [login]);
    const result = await withStoreLock(async () => {
        const invite = await readInvite(env, code);
        if (!invite) {
            return { error: jsonResponse({ error: "not_found", message: "邀请码不存在或已过期" }, 404, cors) };
        }
        if (invite.owner !== login) {
            return { error: jsonResponse({ error: "forbidden", message: "只有发起人可以取消邀请" }, 403, cors) };
        }
        const participants = (invite.participants || []).slice();
        await env.ACCOUNTS_KV.delete(chatInviteKey(code));
        await env.ACCOUNTS_KV.delete(chatInviteOwnerKey(login));
        return { participants };
    });

    if (result.error) {
        return result.error;
    }

    if (result.participants.length) {
        await notifyChat(env, result.participants, { type: "invite:cancelled", code });
    }
    return jsonResponse({ ok: true, cancelled: true }, 200, cors);
}

/* ───────────────── 1.0.0：拼手速红包 ───────────────── */

async function loadAccountsForLock(env) {
    return await readKvAccounts(env);
}

async function saveAccountsForLock(env, accounts) {
    await env.ACCOUNTS_KV.put(STORE_KEY, JSON.stringify(accounts));
    writeMemory(env, accounts);
    await mirrorToGithub(env, accounts);
}

function balanceCents(account) {
    const cents = toCents(account && account.money !== undefined ? account.money : "0.00");
    return cents === null ? 0 : cents;
}

function redPacketCapacity(packet, conv, accounts) {
    const sender = packet.sender;
    const members = conv.public ? Object.keys(accounts) : (conv.members || []);
    const allow = Array.isArray(packet.allow) && packet.allow.length ? packet.allow : [];
    const eligible = (allow.length ? allow : members).filter((login) => login !== sender && accounts[login]);
    const grabbed = new Set((packet.grabs || []).map((item) => item.login));
    const pending = eligible.filter((login) => !grabbed.has(login));
    const limit = Number(packet.count) > 0
        ? Math.max(0, Number(packet.count) - (packet.grabs || []).length)
        : pending.length;
    return Math.min(pending.length, limit);
}

function randomShareCents(remainCents, capacity) {
    if (capacity <= 1) {
        return remainCents;
    }
    const max = remainCents - (capacity - 1);
    if (max <= 1) {
        return 1;
    }
    const average = Math.floor(remainCents / capacity);
    const upper = Math.max(1, Math.min(max, average * 2));
    return Math.min(max, 1 + Math.floor(Math.random() * upper));
}

async function handleChatRedPacketCreate(request, env, cors, id) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const body = plainObject(await readJsonBody(request));
    const totalCents = toCents(body.total ?? body.amount);
    if (totalCents === null || totalCents < 1) {
        return jsonResponse({ error: "bad_request", message: "红包金额至少 0.01 元" }, 400, cors);
    }
    if (totalCents > CHAT_REDPACKET_MAX_CENTS) {
        return jsonResponse({ error: "bad_request", message: `单个红包最多 ${fromCents(CHAT_REDPACKET_MAX_CENTS)} 元` }, 400, cors);
    }
    let count = Number(body.count);
    count = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
    const note = String(body.note ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
    const allowRequested = Array.isArray(body.allow)
        ? Array.from(new Set(body.allow.map((item) => String(item || "").trim()).filter(Boolean)))
        : [];

    if (count && count > totalCents) {
        return jsonResponse({
            error: "bad_request",
            message: `${fromCents(totalCents)} 元的红包最多只能分给 ${totalCents} 个人（每人至少 0.01 元）`
        }, 400, cors);
    }
    if (allowRequested.length > CHAT_REDPACKET_ALLOW_LIMIT) {
        return jsonResponse({ error: "bad_request", message: `最多指定 ${CHAT_REDPACKET_ALLOW_LIMIT} 人可以抢` }, 400, cors);
    }
    if (allowRequested.length && allowRequested.length > totalCents) {
        return jsonResponse({
            error: "bad_request",
            message: `指定 ${allowRequested.length} 人可以抢，但 ${fromCents(totalCents)} 元最多只能分给 ${totalCents} 个人`
        }, 400, cors);
    }

    const result = await withStoreLock(async () => {
        const loaded = await loadConversationFor(env, id, login, cors);
        if (loaded.error) {
            return { error: loaded.error };
        }
        const conv = loaded.conv;
        if (chatGroupDissolved(conv)) {
            return { error: chatDissolvedResponse(cors) };
        }
        if (conv.type !== "group") {
            return { error: jsonResponse({ error: "bad_request", message: "只能在群聊里发红包" }, 400, cors) };
        }

        const store = await loadAccountsForLock(env);
        const sender = store[login];
        if (!sender) {
            return { error: jsonResponse({ error: "not_found", message: "账户不存在" }, 404, cors) };
        }
        const balance = balanceCents(sender);
        if (balance < totalCents) {
            return {
                error: jsonResponse(
                    { error: "insufficient_balance", message: `余额不足，当前余额 ${fromCents(balance)} VTX` },
                    400,
                    cors
                )
            };
        }

        const members = conv.public ? Object.keys(store) : (conv.members || []);
        const allow = allowRequested.filter((item) => members.includes(item) && item !== login);
        if (allowRequested.length && allow.length !== allowRequested.length) {
            return { error: jsonResponse({ error: "bad_request", message: "被指定的人必须都在这个群里" }, 400, cors) };
        }
        const capacity = allow.length || Math.max(0, members.length - 1);
        if (capacity === 0) {
            return { error: jsonResponse({ error: "bad_request", message: "这个群里只有你自己，没有人可以抢" }, 400, cors) };
        }
        const limit = count || 0;
        if (limit && limit > capacity) {
            return {
                error: jsonResponse(
                    { error: "bad_request", message: `最多只有 ${capacity} 个人可以抢` },
                    400,
                    cors
                )
            };
        }
        if (totalCents < (limit || capacity)) {
            return {
                error: jsonResponse({
                    error: "bad_request",
                    message: `${fromCents(totalCents)} 元最多只能分给 ${totalCents} 个人（每人至少 0.01 元）`
                }, 400, cors)
            };
        }

        sender.money = addMoney(sender.money, -totalCents);
        sender.trades = Array.isArray(sender.trades) ? sender.trades : [];
        sender.trades.push({
            name: "拼手速红包",
            description: `在群聊里发出 ${fromCents(totalCents)} 元红包`,
            time: shanghaiTimestamp(),
            price: `-${fromCents(totalCents)}`
        });
        await saveAccountsForLock(env, store);

        const messages = await readChatMessages(env, conv.id);
        const at = Date.now();
        const message = {
            id: randomCode(9),
            conversation: conv.id,
            sender: login,
            senderName: chatMemberAlias(conv, store, login),
            type: "redpacket",
            text: note || "拼手速红包",
            media: null,
            replyTo: null,
            mentions: [],
            forwarded: false,
            at,
            time: shanghaiTimestamp(at),
            packet: {
                id: `rp_${randomCode(6)}`,
                sender: login,
                senderName: chatMemberAlias(conv, store, login),
                totalCents,
                remainCents: totalCents,
                count: limit,
                allow,
                grabs: [],
                note,
                createdAt: at,
                expiresAt: at + CHAT_REDPACKET_TTL_MS,
                closed: false
            }
        };

        await appendMessage(env, conv, message);
        await saveConversation(env, conv);

        return {
            message,
            targets: conversationTargets(conv, store),
            view: conversationView(
                env,
                conv,
                chatEntry(await loadChatUser(env, login), conv.id),
                [...messages, message],
                login,
                store
            ),
            balance: sender.money
        };
    });

    if (result.error) {
        return result.error;
    }

    await notifyChat(env, result.targets, {
        type: "message",
        conversation: result.view,
        message: messageView(result.message)
    });

    return jsonResponse({
        ok: true,
        conversation: result.view,
        message: messageView(result.message),
        balance: result.balance
    }, 201, cors);
}

async function handleChatRedPacketGrab(request, env, cors, messageId) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const url = new URL(request.url);
    const convId = chatConversationId(url.searchParams.get("conversation") || "");
    if (!convId) {
        return jsonResponse({ error: "bad_request", message: "缺少会话 id" }, 400, cors);
    }

    const result = await withStoreLock(async () => {
        const conv = await readConversation(env, convId);
        if (!conv) {
            return { error: jsonResponse({ error: "not_found", message: "会话不存在" }, 404, cors) };
        }
        if (!chatMemberOf(conv, login)) {
            return { error: chatNotAMember(cors) };
        }
        const messages = await readChatMessages(env, convId);
        const message = messages.find((item) => item.id === messageId);
        if (!message || message.type !== "redpacket" || !message.packet) {
            return { error: jsonResponse({ error: "not_found", message: "红包不存在" }, 404, cors) };
        }
        const packet = message.packet;
        const store = await loadAccountsForLock(env);

        if (message.sender === login) {
            return { error: jsonResponse({ error: "forbidden", message: "不能抢自己发的红包" }, 403, cors) };
        }
        if (Array.isArray(packet.allow) && packet.allow.length && !packet.allow.includes(login)) {
            return { error: jsonResponse({ error: "forbidden", message: "这个红包只给指定的人抢" }, 403, cors) };
        }
        if ((packet.grabs || []).some((item) => item.login === login)) {
            return { error: jsonResponse({ error: "already_grabbed", message: "你已经抢过这个红包了" }, 409, cors) };
        }
        if (packet.closed || packet.remainCents <= 0) {
            return { error: jsonResponse({ error: "packet_empty", message: "红包已经被抢完了" }, 410, cors) };
        }
        if (Number(packet.count) > 0 && (packet.grabs || []).length >= Number(packet.count)) {
            return { error: jsonResponse({ error: "packet_empty", message: "红包已经被抢完了" }, 410, cors) };
        }
        if (Number(packet.expiresAt) && Number(packet.expiresAt) < Date.now()) {
            return { error: jsonResponse({ error: "packet_expired", message: "红包已过期" }, 410, cors) };
        }

        const capacity = redPacketCapacity(packet, conv, store);
        if (capacity <= 0) {
            return { error: jsonResponse({ error: "packet_empty", message: "红包已经被抢完了" }, 410, cors) };
        }

        const cents = randomShareCents(packet.remainCents, capacity);
        const grabber = store[login];
        if (!grabber) {
            return { error: jsonResponse({ error: "not_found", message: "账户不存在" }, 404, cors) };
        }

        grabber.money = addMoney(grabber.money, cents);
        grabber.trades = Array.isArray(grabber.trades) ? grabber.trades : [];
        grabber.trades.push({
            name: "拼手速红包",
            description: `抢到 ${message.senderName || message.sender} 发的红包`,
            time: shanghaiTimestamp(),
            price: `+${fromCents(cents)}`
        });

        packet.grabs = packet.grabs || [];
        packet.grabs.push({
            login,
            name: chatMemberAlias(conv, store, login),
            cents,
            at: Date.now(),
            time: shanghaiTimestamp()
        });
        packet.remainCents -= cents;
        if (packet.remainCents <= 0
            || (Number(packet.count) > 0 && packet.grabs.length >= Number(packet.count))) {
            packet.closed = true;
            packet.remainCents = Math.max(0, packet.remainCents);
        }
        await saveAccountsForLock(env, store);
        message.packet = packet;
        await saveChatMessages(env, convId, messages);

        return {
            packet,
            cents,
            targets: conversationTargets(conv, store),
            view: messageView(message),
            balance: grabber.money
        };
    });

    if (result.error) {
        return result.error;
    }

    await notifyChat(env, result.targets, {
        type: "message:packet",
        conversation: convId,
        message: result.view
    });

    return jsonResponse({
        ok: true,
        cents: result.cents,
        amount: fromCents(result.cents),
        balance: result.balance,
        packet: result.packet
    }, 200, cors);
}

async function handleChatRedPacketDetail(request, env, cors, messageId) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const url = new URL(request.url);
    const convId = chatConversationId(url.searchParams.get("conversation") || "");
    if (!convId) {
        return jsonResponse({ error: "bad_request", message: "缺少会话 id" }, 400, cors);
    }

    const conv = await readConversation(env, convId);
    if (!conv) {
        return jsonResponse({ error: "not_found", message: "会话不存在" }, 404, cors);
    }
    if (!chatMemberOf(conv, login)) {
        return chatNotAMember(cors);
    }
    const messages = await readChatMessages(env, convId);
    const message = messages.find((item) => item.id === messageId);
    if (!message || message.type !== "redpacket" || !message.packet) {
        return jsonResponse({ error: "not_found", message: "红包不存在" }, 404, cors);
    }

    const mine = (message.packet.grabs || []).find((item) => item.login === login);
    return jsonResponse({
        ok: true,
        message: messageView(message),
        mine: mine ? { cents: mine.cents, amount: fromCents(mine.cents), time: mine.time } : null
    }, 200, cors);
}

async function handleChatRedPacketRefund(request, env, cors, messageId) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }

    const login = session.payload.sub;
    const url = new URL(request.url);
    const convId = chatConversationId(url.searchParams.get("conversation") || "");
    if (!convId) {
        return jsonResponse({ error: "bad_request", message: "缺少会话 id" }, 400, cors);
    }

    const result = await withStoreLock(async () => {
        const conv = await readConversation(env, convId);
        if (!conv) {
            return { error: jsonResponse({ error: "not_found", message: "会话不存在" }, 404, cors) };
        }
        const messages = await readChatMessages(env, convId);
        const message = messages.find((item) => item.id === messageId);
        if (!message || message.type !== "redpacket" || !message.packet) {
            return { error: jsonResponse({ error: "not_found", message: "红包不存在" }, 404, cors) };
        }
        if (message.sender !== login) {
            return { error: jsonResponse({ error: "forbidden", message: "只有发红包的人可以退回剩余金额" }, 403, cors) };
        }
        const packet = message.packet;
        if (packet.closed || packet.remainCents <= 0) {
            return { error: jsonResponse({ error: "packet_empty", message: "红包已经抢完了，没有剩余金额" }, 410, cors) };
        }

        const store = await loadAccountsForLock(env);
        const sender = store[login];
        if (sender) {
            sender.money = addMoney(sender.money, packet.remainCents);
            sender.trades = Array.isArray(sender.trades) ? sender.trades : [];
            sender.trades.push({
                name: "拼手速红包退回",
                description: "退回未被领取的红包金额",
                time: shanghaiTimestamp(),
                price: `+${fromCents(packet.remainCents)}`
            });
            await saveAccountsForLock(env, store);
        }
        const refunded = packet.remainCents;
        packet.remainCents = 0;
        packet.closed = true;
        message.packet = packet;
        await saveChatMessages(env, convId, messages);

        return {
            refunded,
            balance: sender ? sender.money : "",
            targets: conversationTargets(conv, store),
            view: messageView(message)
        };
    });

    if (result.error) {
        return result.error;
    }

    await notifyChat(env, result.targets, { type: "message:packet", conversation: convId, message: result.view });
    return jsonResponse({
        ok: true,
        refunded: fromCents(result.refunded),
        balance: result.balance,
        packet: result.view.packet
    }, 200, cors);
}

/* ───────────────── 1.7.3：聊天室转账 ─────────────────
   流程和微信一致：发起时先扣发送方余额，记一条「待收款」消息；
   收款人点「收款」后钱才进对方账户；24 小时内没人收，发送方可以退回。
   转账需要账户密码确认（与 /api/me/transfer 一致）。 */

async function handleChatTransferCreate(request, env, cors, id) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }
    if (throttled(tradeAttempts, clientIp(request), TRADE_WINDOW_MS, TRADE_MAX_ATTEMPTS)) {
        return jsonResponse({ error: "too_many_requests", message: "转账过于频繁，请稍后再试" }, 429, cors);
    }

    const login = session.payload.sub;
    const body = plainObject(await readJsonBody(request));
    const amountCents = toCents(body.amount ?? body.total);
    const password = String(body.password ?? "");
    const note = String(body.note ?? "").replace(/\s+/g, " ").trim().slice(0, CHAT_TRANSFER_NOTE_MAX);
    let target = String(body.to ?? body.recipient ?? "").trim();

    if (amountCents === null || amountCents < 1) {
        return jsonResponse({ error: "bad_request", message: "转账金额至少 0.01 VTX" }, 400, cors);
    }
    if (amountCents > MAX_TRADE_CENTS) {
        return jsonResponse({ error: "bad_request", message: `单笔转账不能超过 ${fromCents(MAX_TRADE_CENTS)} VTX` }, 400, cors);
    }
    if (!password) {
        return jsonResponse({ error: "bad_request", message: "转账需要输入账户密码" }, 400, cors);
    }

    const result = await withStoreLock(async () => {
        await ensurePublicGroups(env);
        const loaded = await loadConversationFor(env, id, login, cors);
        if (loaded.error) {
            return { error: loaded.error };
        }
        const conv = loaded.conv;
        if (chatGroupDissolved(conv)) {
            return { error: chatDissolvedResponse(cors) };
        }

        const store = await loadAccountsForLock(env);
        const sender = store[login];
        if (!sender) {
            return { error: jsonResponse({ error: "not_found", message: "账户不存在" }, 404, cors) };
        }

        const members = conv.public ? Object.keys(store) : (conv.members || []);
        if (conv.type === "direct") {
            const peer = members.find((item) => item !== login) || "";
            if (!peer) {
                return { error: jsonResponse({ error: "bad_request", message: "单聊里没有收款人" }, 400, cors) };
            }
            if (target && target !== peer) {
                return { error: jsonResponse({ error: "bad_request", message: "单聊只能转账给对方" }, 400, cors) };
            }
            target = peer;
        } else if (!target) {
            return { error: jsonResponse({ error: "bad_request", message: "请选择收款人" }, 400, cors) };
        }

        if (target === login) {
            return { error: jsonResponse({ error: "bad_request", message: "不能给自己转账" }, 400, cors) };
        }
        if (!members.includes(target) || !store[target]) {
            return { error: jsonResponse({ error: "bad_request", message: "收款人必须是这个会话里的成员" }, 400, cors) };
        }

        await checkPassword(sender, password);

        const balance = balanceCents(sender);
        if (balance < amountCents) {
            return {
                error: jsonResponse(
                    { error: "insufficient_balance", message: `余额不足，当前余额 ${fromCents(balance)} VTX` },
                    400,
                    cors
                )
            };
        }

        const at = Date.now();
        const time = shanghaiTimestamp(at);
        const senderName = chatMemberAlias(conv, store, login);
        const targetName = chatMemberAlias(conv, store, target);
        const price = fromCents(amountCents);

        sender.money = addMoney(sender.money, -amountCents);
        pushTrade(sender, {
            name: "转账",
            description: note || `聊天室转账给 ${targetName}`,
            time,
            price: `-${price}`,
            from: senderName,
            to: targetName
        });
        await saveAccountsForLock(env, store);

        const messages = await readChatMessages(env, conv.id);
        const message = {
            id: randomCode(9),
            conversation: conv.id,
            sender: login,
            senderName,
            type: "transfer",
            text: note,
            media: null,
            replyTo: null,
            mentions: [],
            forwarded: false,
            at,
            time,
            transfer: {
                id: `tf_${randomCode(6)}`,
                from: login,
                fromName: senderName,
                to: target,
                toName: targetName,
                cents: amountCents,
                note,
                status: "pending",
                createdAt: at,
                claimedAt: 0,
                expiresAt: at + CHAT_TRANSFER_TTL_MS
            }
        };

        await appendMessage(env, conv, message);
        await saveConversation(env, conv);

        return {
            message,
            targets: conversationTargets(conv, store),
            view: conversationView(
                env,
                conv,
                chatEntry(await loadChatUser(env, login), conv.id),
                [...messages, message],
                login,
                store
            ),
            balance: sender.money
        };
    });

    if (result.error) {
        return result.error;
    }

    await notifyChat(env, result.targets, {
        type: "message",
        conversation: result.view,
        message: messageView(result.message)
    });

    return jsonResponse({
        ok: true,
        conversation: result.view,
        message: messageView(result.message),
        balance: result.balance
    }, 201, cors);
}

async function handleChatTransferClaim(request, env, cors, messageId) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }
    if (throttled(tradeAttempts, clientIp(request), TRADE_WINDOW_MS, TRADE_MAX_ATTEMPTS)) {
        return jsonResponse({ error: "too_many_requests", message: "操作过于频繁，请稍后再试" }, 429, cors);
    }

    const login = session.payload.sub;
    const convId = chatConversationId(new URL(request.url).searchParams.get("conversation") || "");
    if (!convId) {
        return jsonResponse({ error: "bad_request", message: "缺少会话 id" }, 400, cors);
    }

    const result = await withStoreLock(async () => {
        const conv = await readConversation(env, convId);
        if (!conv) {
            return { error: jsonResponse({ error: "not_found", message: "会话不存在" }, 404, cors) };
        }
        if (!chatMemberOf(conv, login) && !isPlatformAdmin(env, login)) {
            return { error: chatNotAMember(cors) };
        }

        const messages = await readChatMessages(env, convId);
        const message = messages.find((item) => item.id === messageId);
        if (!message || message.type !== "transfer" || !message.transfer) {
            return { error: jsonResponse({ error: "not_found", message: "转账不存在" }, 404, cors) };
        }
        const transfer = message.transfer;

        if (transfer.to !== login) {
            return { error: jsonResponse({ error: "forbidden", message: "这笔转账不是给你的" }, 403, cors) };
        }
        if (transfer.status === "claimed") {
            return { error: jsonResponse({ error: "already_claimed", message: "你已经收过这笔转账了" }, 409, cors) };
        }
        if (transfer.status === "refunded") {
            return { error: jsonResponse({ error: "transfer_refunded", message: "这笔转账已经被退回" }, 410, cors) };
        }
        if (transfer.status === "expired" || (Number(transfer.expiresAt) && Number(transfer.expiresAt) < Date.now())) {
            transfer.status = "expired";
            message.transfer = transfer;
            await saveChatMessages(env, convId, messages);
            if (conv.lastMessage && conv.lastMessage.id === message.id) {
                conv.lastMessage = message;
                await saveConversation(env, conv);
            }
            const store = await loadAccountsForLock(env);
            return {
                notify: {
                    targets: conversationTargets(conv, store),
                    event: { type: "message:transfer", conversation: convId, message: messageView(message) }
                },
                error: jsonResponse({ error: "transfer_expired", message: "转账已超过 24 小时，请让发送方退回" }, 410, cors)
            };
        }

        const store = await loadAccountsForLock(env);
        const recipient = store[login];
        if (!recipient) {
            return { error: jsonResponse({ error: "not_found", message: "账户不存在" }, 404, cors) };
        }

        const time = shanghaiTimestamp();
        recipient.money = addMoney(recipient.money, transfer.cents);
        pushTrade(recipient, {
            name: "转账",
            description: transfer.note || `收到 ${transfer.fromName || transfer.from} 的聊天室转账`,
            time,
            price: `+${fromCents(transfer.cents)}`,
            from: transfer.fromName || transfer.from,
            to: transfer.toName || transfer.to
        });

        transfer.status = "claimed";
        transfer.claimedAt = Date.now();
        transfer.claimedTime = time;
        message.transfer = transfer;
        await saveAccountsForLock(env, store);
        await saveChatMessages(env, convId, messages);
        if (conv.lastMessage && conv.lastMessage.id === message.id) {
            conv.lastMessage = message;
            await saveConversation(env, conv);
        }

        return {
            transfer,
            cents: transfer.cents,
            balance: recipient.money,
            targets: conversationTargets(conv, store),
            view: messageView(message)
        };
    });

    if (result.error) {
        if (result.notify) {
            await notifyChat(env, result.notify.targets, result.notify.event);
        }
        return result.error;
    }

    await notifyChat(env, result.targets, {
        type: "message:transfer",
        conversation: convId,
        message: result.view
    });

    return jsonResponse({
        ok: true,
        cents: result.cents,
        amount: fromCents(result.cents),
        balance: result.balance,
        transfer: result.transfer
    }, 200, cors);
}

async function handleChatTransferRefund(request, env, cors, messageId) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const guard = chatGuard(env, cors);
    if (guard) {
        return guard;
    }
    if (throttled(tradeAttempts, clientIp(request), TRADE_WINDOW_MS, TRADE_MAX_ATTEMPTS)) {
        return jsonResponse({ error: "too_many_requests", message: "操作过于频繁，请稍后再试" }, 429, cors);
    }

    const login = session.payload.sub;
    const convId = chatConversationId(new URL(request.url).searchParams.get("conversation") || "");
    if (!convId) {
        return jsonResponse({ error: "bad_request", message: "缺少会话 id" }, 400, cors);
    }

    const result = await withStoreLock(async () => {
        const conv = await readConversation(env, convId);
        if (!conv) {
            return { error: jsonResponse({ error: "not_found", message: "会话不存在" }, 404, cors) };
        }
        if (!chatMemberOf(conv, login) && !isPlatformAdmin(env, login)) {
            return { error: chatNotAMember(cors) };
        }

        const messages = await readChatMessages(env, convId);
        const message = messages.find((item) => item.id === messageId);
        if (!message || message.type !== "transfer" || !message.transfer) {
            return { error: jsonResponse({ error: "not_found", message: "转账不存在" }, 404, cors) };
        }
        const transfer = message.transfer;

        if (transfer.from !== login) {
            return { error: jsonResponse({ error: "forbidden", message: "只有转账发起人可以退回" }, 403, cors) };
        }
        if (transfer.status === "claimed") {
            return { error: jsonResponse({ error: "already_claimed", message: "对方已经收款，不能退回" }, 410, cors) };
        }
        if (transfer.status === "refunded") {
            return { error: jsonResponse({ error: "already_refunded", message: "这笔转账已经退回过" }, 409, cors) };
        }

        const store = await loadAccountsForLock(env);
        const sender = store[login];
        if (!sender) {
            return { error: jsonResponse({ error: "not_found", message: "账户不存在" }, 404, cors) };
        }

        const time = shanghaiTimestamp();
        sender.money = addMoney(sender.money, transfer.cents);
        pushTrade(sender, {
            name: "转账退回",
            description: transfer.note || "未收款的聊天室转账退回",
            time,
            price: `+${fromCents(transfer.cents)}`,
            from: transfer.toName || transfer.to,
            to: transfer.fromName || transfer.from
        });

        transfer.status = "refunded";
        transfer.refundedAt = Date.now();
        transfer.refundedTime = time;
        message.transfer = transfer;
        await saveAccountsForLock(env, store);
        await saveChatMessages(env, convId, messages);
        if (conv.lastMessage && conv.lastMessage.id === message.id) {
            conv.lastMessage = message;
            await saveConversation(env, conv);
        }

        return {
            transfer,
            refunded: transfer.cents,
            balance: sender.money,
            targets: conversationTargets(conv, store),
            view: messageView(message)
        };
    });

    if (result.error) {
        return result.error;
    }

    await notifyChat(env, result.targets, {
        type: "message:transfer",
        conversation: convId,
        message: result.view
    });

    return jsonResponse({
        ok: true,
        refunded: fromCents(result.refunded),
        balance: result.balance,
        transfer: result.transfer
    }, 200, cors);
}

async function handleChatRoomCompat(request, env, cors) {    const url = new URL(request.url);
    const room = String(url.searchParams.get("room") || "").trim();

    if (request.method === "GET") {
        if (!chatConversationId(room)) {
            return jsonResponse({ error: "bad_request", message: "房间名称不合法" }, 400, cors);
        }
        return await handleChatMessagesList(request, env, cors, room);
    }

    if (request.method === "POST") {
        const body = plainObject(await readJsonBody(request));
        const target = String(body.room || room || "").trim();
        if (!chatConversationId(target)) {
            return jsonResponse({ error: "bad_request", message: "房间名称不合法" }, 400, cors);
        }
        const cloned = new Request(request.url, {
            method: "POST",
            headers: request.headers,
            body: JSON.stringify({ ...body, type: "text" })
        });
        return await handleChatSend(cloned, env, cors, target, target);
    }

    return jsonResponse({ error: "method_not_allowed", message: "不支持的方法" }, 405, cors);
}

async function handleChatSocket(request, env, cors) {
    if (!chatEnabled(env) || !hasKv(env)) {
        return chatNotReady(cors);
    }

    const url = new URL(request.url);
    const token = String(url.searchParams.get("token") || "");
    const header = request.headers.get("Authorization") || "";
    const bearer = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
    const payload = await verifyToken(token || bearer, env.SIGNING_SECRET);

    if (!payload) {
        return jsonResponse({ error: "unauthorized", message: "token 无效或已过期" }, 401, cors);
    }

    if (!env.CHAT || typeof env.CHAT.idFromName !== "function") {
        return jsonResponse({
            error: "chat_ws_unavailable",
            message: "实时通道未配置，请降级使用轮询",
            realtime: "polling"
        }, 503, cors);
    }

    const headers = new Headers();
    headers.set("upgrade", "websocket");
    headers.set("x-vtx-login", payload.sub);
    const stub = env.CHAT.get(env.CHAT.idFromName("hub"));
    return await stub.fetch("https://chat-hub/ws", { headers });
}

/* ───────── 1.7.1：Vitx® 视频（站点级存储） ─────────
   视频文件优先放 R2（env.VIDEO_BUCKET，支持 5 GB 分片上传）；
   没有绑定 R2 时退回 KV 单次写入（受 KV 单值约 25 MB 限制）。
     video:index            → [视频 id, ...]（新的在前）
     video:meta:<id>        → 元信息（JSON，含分片上传进度）
     video:comments:<id>    → [{ id, user, userName, text, at, likes: [] }]
   状态：draft（刚建 / 正在分片上传）→ pending（等审核）→ published / rejected。 */

const VIDEO_VERSION = "15.1.0";
const VIDEO_MAX_BYTES = 5 * 1024 * 1024 * 1024;
const VIDEO_MAX_DURATION_SECONDS = 100 * 60 * 60;
const VIDEO_CHUNK_BYTES = 20 * 1024 * 1024;
const VIDEO_MAX_PARTS = 10000;

/* 1.7.2：没开通 R2 时，文件改存 GitHub Release（每个视频一个「草稿」release，
   资源名 p001、p002…）。草稿 release 不对外公开，播放仍然要经过 Worker 鉴权和
   Range，可见性规则跟 R2 / KV 完全一样。分片取 32 MB：1 GB 约 32 片，每次请求
   只传几秒的数据，断线可以只补缺的那几片；GitHub 单资源上限 2 GB。 */
const VIDEO_GH_TAG_PREFIX = "video-store/";
const VIDEO_GH_CHUNK_BYTES = 32 * 1024 * 1024;
const VIDEO_GH_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const GH_API_BASE = "https://api.github.com";
const GH_UPLOAD_BASE = "https://uploads.github.com";
const VIDEO_COIN_CENTS = 500;
const VIDEO_TITLE_MAX = 60;
const VIDEO_DESC_MAX = 300;
const VIDEO_TAG_MAX = 5;
const VIDEO_TAG_LEN = 16;
const VIDEO_LIST_LIMIT = 60;
const VIDEO_INDEX_LIMIT = 500;
const VIDEO_COMMENT_MAX = 300;
const VIDEO_COMMENT_KEEP = 300;
/* 1.8.1：关注 UP 主（每位账户最多关注 500 人；单个 UP 主最多记录 5000 个关注者） */
const VIDEO_FOLLOW_LIMIT = 500;
const VIDEO_FOLLOWER_LIMIT = 5000;
const VIDEO_FOLLOW_PREFIX = "video:follows:";
const VIDEO_FOLLOWER_PREFIX = "video:followers:";
/* 1.8.2：举报视频 */
const VIDEO_REPORT_REASONS = new Set([
    "plagiarism",
    "copyright",
    "misleading",
    "inappropriate",
    "spam",
    "other"
]);
const VIDEO_REPORT_LIMIT = 500;
const VIDEO_REPORT_DETAIL_MAX = 500;
const VIDEO_REPORT_MEDIA_MAX_BYTES = 4 * 1024 * 1024;
const VIDEO_REPORT_MEDIA_TTL_SECONDS = 30 * 24 * 60 * 60;
const VIDEO_REPORTS_KEY = "video:reports";
const VIDEO_REPORT_MEDIA_PREFIX = "video:report-media:";
const VIDEO_REPORT_MEDIA_META_PREFIX = "video:report-media-meta:";
const VIDEO_REPORT_MEDIA_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const VIDEO_REPORT_ID_PATTERN = /^rp_[A-Za-z0-9_-]{4,32}$/;
const VIDEO_CATEGORIES = new Set(["游戏", "娱乐", "音乐", "VLOG", "生活", "饮食", "学习"]);
const VIDEO_DECLARATIONS = new Set(["ai", "marketing", "fiction", "repost", "sponsor", "warning"]);
const VIDEO_INDEX_KEY = "video:index";
const VIDEO_META_PREFIX = "video:meta:";
const VIDEO_FILE_PREFIX = "video:file:";
const VIDEO_COMMENT_PREFIX = "video:comments:";
const VIDEO_CHUNK_PREFIX = "video:chunk:";
const VIDEO_SEEDED_KEY = "video:seeded";
const VIDEO_ID_PATTERN = /^v_[A-Za-z0-9_-]{4,32}$/;

function videoMetaKey(id) {
    return `${VIDEO_META_PREFIX}${id}`;
}

function videoFileKey(id) {
    return `${VIDEO_FILE_PREFIX}${id}`;
}

function videoCommentKey(id) {
    return `${VIDEO_COMMENT_PREFIX}${id}`;
}

function videoFollowKey(login) {
    return `${VIDEO_FOLLOW_PREFIX}${login}`;
}

function videoFollowerKey(owner) {
    return `${VIDEO_FOLLOWER_PREFIX}${owner}`;
}

function videoReportMediaKey(id) {
    return `${VIDEO_REPORT_MEDIA_PREFIX}${id}`;
}

function videoReportMediaMetaKey(id) {
    return `${VIDEO_REPORT_MEDIA_META_PREFIX}${id}`;
}

/* 没有 R2 时，文件按 20 MB 切片存进 KV：video:chunk:<id>:<n>（n 从 1 开始） */
function videoChunkKey(id, index) {
    return `${VIDEO_CHUNK_PREFIX}${id}:${index}`;
}

/* 1.7.1：大文件走 R2；没绑定就返回 null，相关接口改用 KV */

function videoBucket(env) {
    const bucket = env && env.VIDEO_BUCKET;
    return bucket && typeof bucket.get === "function" ? bucket : null;
}

/* 1.7.2：GitHub 存储。要 GITHUB_TOKEN（Contents 读写）和仓库名（默认 env.REPO，
   也可以用 VIDEO_GH_REPO 指向别的仓库）。令牌或仓库名缺一个就不启用；
   想把文件强制留在 KV，就把 VIDEO_GH_REPO 设成 "off"。 */
function videoGithub(env) {
    const token = String((env && env.GITHUB_TOKEN) || "").trim();
    const repo = String((env && (env.VIDEO_GH_REPO || env.REPO)) || "").trim();
    if (/^(off|none|kv)$/i.test(repo)) {
        return null;
    }
    if (!token || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
        return null;
    }
    return { token, repo };
}

/* 文件存哪儿：R2 > GitHub Release > KV 分块（跟 1.7.1 的优先级一致，绑了 R2 就用 R2） */
function videoStorageKind(env) {
    if (videoBucket(env)) {
        return "r2";
    }
    return videoGithub(env) ? "gh" : "kv";
}

/* 每个后端的分片大小和单文件上限都不一样，接口统一从这里取 */
function videoLimits(env) {
    const kind = videoStorageKind(env);
    if (kind === "gh") {
        return { kind, chunkBytes: VIDEO_GH_CHUNK_BYTES, maxBytes: VIDEO_GH_MAX_BYTES };
    }
    return { kind, chunkBytes: VIDEO_CHUNK_BYTES, maxBytes: VIDEO_MAX_BYTES };
}

function ghReleaseTag(id) {
    return `${VIDEO_GH_TAG_PREFIX}${id}`;
}

/* 片号 → 资源名。GitHub 的 release 里资源名必须唯一，重传前要先删旧的 */
function ghPartName(index) {
    return `p${String(index).padStart(3, "0")}`;
}

async function ghFailure(response, action) {
    let detail = "";
    try {
        const text = await response.text();
        try {
            const data = JSON.parse(text);
            detail = String((data && (data.message || data.error)) || "");
        } catch (error) {
            detail = text;
        }
    } catch (error) {
        detail = "";
    }
    const suffix = detail ? `：${detail.slice(0, 160)}` : "";
    return new Error(`${action}失败（GitHub HTTP ${response.status}）${suffix}`);
}

async function ghCall(storage, url, init) {
    const options = { ...(init || {}) };
    const headers = new Headers(options.headers || undefined);
    headers.set("authorization", `Bearer ${storage.token}`);
    headers.set("x-github-api-version", "2022-11-28");
    headers.set("user-agent", "vtx-api-video-storage");
    if (!headers.has("accept")) {
        headers.set("accept", "application/vnd.github+json");
    }
    options.headers = headers;
    return await fetch(url, options);
}

/* 一个视频一个草稿 release：删视频只要删这个 release，附带的资源一起没 */
async function ghCreateRelease(storage, id) {
    const response = await ghCall(storage, `${GH_API_BASE}/repos/${storage.repo}/releases`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
            tag_name: ghReleaseTag(id),
            name: `视频存储 ${id}`,
            body: "Vitx® 视频文件存储（草稿，不公开）。请不要手动发布或删除这个 release。",
            draft: true,
            prerelease: false
        })
    });
    if (!response.ok) {
        throw await ghFailure(response, "创建 GitHub 存储 release ");
    }
    const data = await response.json().catch(() => null);
    const releaseId = Number(data && data.id);
    if (!releaseId) {
        throw new Error("创建 GitHub 存储 release 失败：返回里没有 id");
    }
    return releaseId;
}

async function ghUploadPart(storage, releaseId, index, buffer) {
    const name = ghPartName(index);
    const url = `${GH_UPLOAD_BASE}/repos/${storage.repo}/releases/${releaseId}/assets?name=${encodeURIComponent(name)}`;
    const response = await ghCall(storage, url, {
        method: "POST",
        headers: { "content-type": "application/octet-stream", accept: "application/vnd.github+json" },
        body: buffer
    });
    if (!response.ok) {
        throw await ghFailure(response, `上传第 ${index} 个分片`);
    }
    const data = await response.json().catch(() => null);
    const assetId = Number(data && data.id);
    if (!assetId) {
        throw new Error(`上传第 ${index} 个分片失败：返回里没有 asset id`);
    }
    return { assetId, size: Number(data && data.size) || buffer.byteLength };
}

async function ghDeleteAsset(storage, assetId) {
    if (!assetId) {
        return;
    }
    try {
        await ghCall(storage, `${GH_API_BASE}/repos/${storage.repo}/releases/assets/${assetId}`, { method: "DELETE" });
    } catch (error) {
        /* 资源本来就没了，不影响后续清理 */
    }
}

async function ghDeleteRelease(storage, releaseId) {
    if (!releaseId) {
        return;
    }
    try {
        await ghCall(storage, `${GH_API_BASE}/repos/${storage.repo}/releases/${releaseId}`, { method: "DELETE" });
    } catch (error) {
        /* 同上 */
    }
}

/* 读一片：草稿 release 的资源要带令牌，先拿 302，再跟到签名地址取字节 */
async function ghOpenAsset(storage, assetId, range) {
    const headers = { accept: "application/octet-stream" };
    if (range) {
        headers.range = `bytes=${range.start}-${range.end}`;
    }
    return await ghCall(storage, `${GH_API_BASE}/repos/${storage.repo}/releases/assets/${assetId}`, { headers });
}

/* 上游不认 Range（回 200 整片）时，从这里切出真正要的字节，不整片读进内存 */
function videoStreamSlice(body, from, to) {
    const reader = body.getReader();
    let seen = 0;
    let closed = false;
    return new ReadableStream({
        async pull(controller) {
            if (closed) {
                controller.close();
                return;
            }
            while (true) {
                const step = await reader.read();
                if (step.done) {
                    closed = true;
                    controller.close();
                    return;
                }
                const chunk = step.value;
                const base = seen;
                seen += chunk.byteLength;
                if (seen <= from) {
                    continue;
                }
                const start = Math.max(0, from - base);
                const end = Math.min(chunk.byteLength, to - base + 1);
                if (end > start) {
                    controller.enqueue(chunk.slice(start, end));
                }
                if (seen > to) {
                    closed = true;
                    controller.close();
                    return;
                }
                return;
            }
        },
        cancel() {
            closed = true;
            reader.cancel().catch(() => {});
        }
    });
}

function videoSizeLabel(bytes) {
    const value = Number(bytes) || 0;
    if (value >= 1024 * 1024 * 1024) {
        return `${Math.round(value / 1024 / 1024 / 1024)} GB`;
    }
    return `${Math.round(value / 1024 / 1024)} MB`;
}

function parseVideoDuration(input) {
    if (typeof input === "number" && Number.isFinite(input)) {
        return Math.max(0, Math.round(input));
    }
    const text = String(input == null ? "" : input).trim();
    if (!text) {
        return 0;
    }
    if (/^\d+(\.\d+)?$/.test(text)) {
        return Math.max(0, Math.round(Number(text)));
    }
    const parts = text.split(":").map((item) => Number(item) || 0);
    if (parts.length === 2) {
        return parts[0] * 60 + parts[1];
    }
    if (parts.length === 3) {
        return parts[0] * 3600 + parts[1] * 60 + parts[2];
    }
    return 0;
}

function formatVideoDuration(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const rest = total % 60;
    if (hours > 0) {
        return `${hours}:${String(minutes).padStart(2, "0")}:${String(rest).padStart(2, "0")}`;
    }
    return `${String(minutes).padStart(2, "0")}:${String(rest).padStart(2, "0")}`;
}

/* 解析 Range 头，返回闭区间 [start, end] 或 null */

function videoByteRange(header, total) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || "").trim());
    if (!match || !total) {
        return null;
    }
    let start = match[1] === "" ? NaN : Number(match[1]);
    let end = match[2] === "" ? NaN : Number(match[2]);
    if (!Number.isFinite(start)) {
        start = Math.max(0, total - (Number.isFinite(end) ? end : 0));
        end = total - 1;
    }
    if (!Number.isFinite(end)) {
        end = total - 1;
    }
    start = Math.max(0, Math.min(start, total - 1));
    end = Math.max(start, Math.min(end, total - 1));
    return { start, end };
}

async function readVideoIndex(env) {
    const list = await env.ACCOUNTS_KV.get(VIDEO_INDEX_KEY, "json");
    return Array.isArray(list) ? list.filter((item) => typeof item === "string" && item) : [];
}

async function writeVideoIndex(env, ids) {
    await env.ACCOUNTS_KV.put(VIDEO_INDEX_KEY, JSON.stringify(ids.slice(0, VIDEO_INDEX_LIMIT)));
}

function newVideoId() {
    return `v_${randomCode(9).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 12)}`;
}

async function readVideoMeta(env, id) {
    if (!VIDEO_ID_PATTERN.test(String(id || ""))) {
        return null;
    }
    return plainObject(await env.ACCOUNTS_KV.get(videoMetaKey(id), "json"));
}

async function saveVideoMeta(env, meta) {
    await env.ACCOUNTS_KV.put(videoMetaKey(meta.id), JSON.stringify(meta));
    return meta;
}

async function readVideoComments(env, id) {
    const list = await env.ACCOUNTS_KV.get(videoCommentKey(id), "json");
    return Array.isArray(list) ? list : [];
}

async function saveVideoComments(env, id, list) {
    await env.ACCOUNTS_KV.put(videoCommentKey(id), JSON.stringify(list.slice(-VIDEO_COMMENT_KEEP)));
}

async function readVideoFollows(env, login) {
    const stored = await env.ACCOUNTS_KV.get(videoFollowKey(login), "json");
    return Array.isArray(stored)
        ? Array.from(new Set(stored.filter((item) => typeof item === "string" && item))).slice(0, VIDEO_FOLLOW_LIMIT)
        : [];
}

async function saveVideoFollows(env, login, list) {
    await env.ACCOUNTS_KV.put(videoFollowKey(login), JSON.stringify(list.slice(0, VIDEO_FOLLOW_LIMIT)));
}

async function readVideoFollowers(env, owner) {
    const stored = await env.ACCOUNTS_KV.get(videoFollowerKey(owner), "json");
    return Array.isArray(stored)
        ? Array.from(new Set(stored.filter((item) => typeof item === "string" && item))).slice(0, VIDEO_FOLLOWER_LIMIT)
        : [];
}

async function saveVideoFollowers(env, owner, list) {
    await env.ACCOUNTS_KV.put(videoFollowerKey(owner), JSON.stringify(list.slice(0, VIDEO_FOLLOWER_LIMIT)));
}

async function readVideoReports(env) {
    const stored = await env.ACCOUNTS_KV.get(VIDEO_REPORTS_KEY, "json");
    return Array.isArray(stored)
        ? stored.filter((item) => item && typeof item.id === "string" && item.id)
        : [];
}

async function saveVideoReports(env, list) {
    await env.ACCOUNTS_KV.put(VIDEO_REPORTS_KEY, JSON.stringify(list.slice(-VIDEO_REPORT_LIMIT)));
}

function videoReportView(report) {
    return {
        id: report.id,
        videoId: report.videoId || "",
        videoTitle: report.videoTitle || "",
        videoOwner: report.videoOwner || "",
        videoOwnerName: report.videoOwnerName || report.videoOwner || "",
        reporter: report.reporter || "",
        reporterName: report.reporterName || report.reporter || "",
        reason: report.reason || "other",
        detail: report.detail || "",
        evidence: report.evidence || null,
        status: report.status || "pending",
        at: Number(report.at) || 0,
        time: report.time || "",
        handledBy: report.handledBy || "",
        handledByName: report.handledByName || report.handledBy || "",
        handledAt: Number(report.handledAt) || 0,
        handledTime: report.handledTime || ""
    };
}

/* 1.7.1：删视频时把 R2 与 KV 里的文件都清掉；1.7.2 起还要删 GitHub 存储 release */

async function removeVideoFile(env, id, chunkCount) {
    const bucket = videoBucket(env);
    if (bucket) {
        try {
            await bucket.delete(videoFileKey(id));
        } catch (error) {
            /* 文件可能本来就不存在 */
        }
    }
    await env.ACCOUNTS_KV.delete(videoFileKey(id));

    const meta = await readVideoMeta(env, id);

    // GitHub 存储：一个视频一个草稿 release，删 release 连资源一起删
    const github = videoGithub(env);
    const releaseId = Number((meta && meta.gh && meta.gh.releaseId) || (meta && meta.upload && meta.upload.releaseId) || 0);
    if (github && releaseId) {
        await ghDeleteRelease(github, releaseId);
    }

    // KV 分块：已知块数就按块数删，不知道就一路删到第一块缺失为止
    // GitHub 存储下没有 KV 分块，别白跑一遍（KV 删除也计入每日写入量）
    if (meta && meta.storage === "gh") {
        return;
    }
    const known = Number(chunkCount) || Number(meta && meta.chunkCount) || 0;
    if (known > 0) {
        for (let index = 1; index <= known; index += 1) {
            await env.ACCOUNTS_KV.delete(videoChunkKey(id, index));
        }
        return;
    }
    for (let index = 1; index <= VIDEO_MAX_PARTS; index += 1) {
        const key = videoChunkKey(id, index);
        const existing = await env.ACCOUNTS_KV.get(key);
        if (!existing) {
            break;
        }
        await env.ACCOUNTS_KV.delete(key);
    }
}

/* 1.7.0：老的示例视频（v_demo*）一律当作不存在，清理没跑到也不会露出来 */
function isLegacySeedVideo(meta) {
    return Boolean(meta) && (String(meta.id || "").startsWith(VIDEO_LEGACY_ID_PREFIX) || meta.seed === true);
}

function videoVisibleTo(meta, login, isAdmin) {
    if (!meta || isLegacySeedVideo(meta)) {
        return false;
    }
    if (meta.status === "published") {
        return true;
    }
    return Boolean(isAdmin || (login && meta.owner === login));
}

function videoView(meta, login, isAdmin, options = {}) {
    const likes = Array.isArray(meta.likes) ? meta.likes : [];
    const coins = Array.isArray(meta.coins) ? meta.coins : [];
    const followed = options.followed instanceof Set ? options.followed : null;
    return {
        id: meta.id,
        title: meta.title || "",
        desc: meta.desc || "",
        tags: Array.isArray(meta.tags) ? meta.tags : [],
        cat: meta.cat || "",
        original: Boolean(meta.original),
        declarations: Array.isArray(meta.declarations) ? meta.declarations : [],
        fileName: meta.fileName || "",
        fileType: meta.fileType || "",
        fileSize: Number(meta.fileSize) || 0,
        dur: meta.dur || "00:00",
        durSeconds: Number(meta.durSeconds) || 0,
        owner: meta.owner || "",
        ownerName: meta.ownerName || meta.owner || "",
        status: meta.status || "pending",
        at: Number(meta.at) || 0,
        time: meta.time || "",
        views: Number(meta.views) || 0,
        likes: (Number(meta.baseLikes) || 0) + likes.length,
        liked: Boolean(login && likes.includes(login)),
        coins: coins.length,
        coined: Boolean(login && coins.includes(login)),
        coinCents: Number(meta.coinCents) || 0,
        following: Boolean(login && followed && meta.owner && followed.has(meta.owner)),
        followers: Number(options.followers) || 0,
        comments: Number(meta.commentCount) || 0,
        seed: Boolean(meta.seed),
        mine: Boolean(login && meta.owner === login),
        canReview: Boolean(isAdmin),
        playable: meta.status === "published" || meta.seed === true || (isAdmin && meta.status === "pending")
    };
}

function videoCommentView(comment, login, isAdmin) {
    const likes = Array.isArray(comment.likes) ? comment.likes : [];
    return {
        id: comment.id,
        user: comment.user || "",
        userName: comment.userName || comment.user || "",
        text: comment.text || "",
        card: comment.card || null,
        at: Number(comment.at) || 0,
        likes: (Number(comment.baseLikes) || 0) + likes.length,
        liked: Boolean(login && likes.includes(login)),
        mine: Boolean(login && comment.user === login),
        canRemove: Boolean(isAdmin || (login && comment.user === login))
    };
}

/* 1.7.0：不再注入示例视频；这里做一次性清理，把早期写进 KV 的 v_demo* 全部删掉 */
const VIDEO_PURGED_KEY = "video:purged-seed";
const VIDEO_LEGACY_ID_PREFIX = "v_demo";

async function purgeLegacySeedVideos(env) {
    if (!env.ACCOUNTS_KV) {
        return;
    }
    if (await env.ACCOUNTS_KV.get(VIDEO_PURGED_KEY)) {
        return;
    }

    const index = await readVideoIndex(env);
    const kept = [];
    for (const id of index) {
        const meta = await readVideoMeta(env, id);
        const legacy = String(id).startsWith(VIDEO_LEGACY_ID_PREFIX) || Boolean(meta && meta.seed === true);
        if (legacy) {
            await removeVideoFile(env, id);
            await env.ACCOUNTS_KV.delete(videoMetaKey(id));
            await env.ACCOUNTS_KV.delete(videoCommentKey(id));
            continue;
        }
        kept.push(id);
    }
    if (kept.length !== index.length) {
        await writeVideoIndex(env, kept);
    }

    try {
        const listing = await env.ACCOUNTS_KV.list({ prefix: "video:meta:" });
        const keys = Array.isArray(listing && listing.keys) ? listing.keys : [];
        for (const entry of keys) {
            const name = String(entry && entry.name ? entry.name : "");
            if (!name.startsWith("video:meta:")) {
                continue;
            }
            const id = name.slice("video:meta:".length);
            if (!id.startsWith(VIDEO_LEGACY_ID_PREFIX)) {
                continue;
            }
            await removeVideoFile(env, id);
            await env.ACCOUNTS_KV.delete(videoMetaKey(id));
            await env.ACCOUNTS_KV.delete(videoCommentKey(id));
        }
    } catch (error) {
        /* 列不出来就算了，索引那一步已经清过 */
    }

    await env.ACCOUNTS_KV.delete(VIDEO_SEEDED_KEY);
    await env.ACCOUNTS_KV.put(VIDEO_PURGED_KEY, String(Date.now()));
}

async function handleVideoList(request, env, cors) {
    if (!hasKv(env)) {
        return jsonResponse({ error: "not_ready", message: "服务端没有配置 KV，暂时不能投稿" }, 503, cors);
    }
    await purgeLegacySeedVideos(env);
    const session = await requireSession(request, env, cors);
    const login = session.error ? "" : session.payload.sub;
    const isAdmin = login ? isPlatformAdmin(env, login) : false;
    const followed = login ? new Set(await readVideoFollows(env, login)) : new Set();
    const url = new URL(request.url);
    const cat = String(url.searchParams.get("cat") || "").trim();
    const keyword = String(url.searchParams.get("q") || "").trim().toLowerCase();

    const ids = await readVideoIndex(env);
    const videos = [];
    for (const id of ids.slice(0, VIDEO_LIST_LIMIT * 2)) {
        const meta = await readVideoMeta(env, id);
        if (!meta || !meta.id) {
            continue;
        }
        const visible = !isLegacySeedVideo(meta)
            && (meta.status === "published" || isAdmin || (login && meta.owner === login));
        if (!visible) {
            continue;
        }
        if (cat && meta.cat !== cat) {
            continue;
        }
        if (keyword) {
            const haystack = `${meta.title || ""} ${meta.owner || ""} ${(meta.tags || []).join(" ")} ${meta.id}`.toLowerCase();
            if (!haystack.includes(keyword)) {
                continue;
            }
        }
        videos.push(videoView(meta, login, isAdmin, { followed }));
        if (videos.length >= VIDEO_LIST_LIMIT) {
            break;
        }
    }

    videos.sort((left, right) => (right.at || 0) - (left.at || 0));
    const limits = videoLimits(env);
    return jsonResponse({
        ok: true,
        version: VIDEO_VERSION,
        maxBytes: limits.maxBytes,
        maxDurationSeconds: VIDEO_MAX_DURATION_SECONDS,
        chunkBytes: limits.chunkBytes,
        coinCents: VIDEO_COIN_CENTS,
        r2: limits.kind === "r2",
        storage: limits.kind,
        login,
        isAdmin,
        following: Array.from(followed),
        count: videos.length,
        videos
    }, 200, cors);
}

async function handleVideoCreate(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    if (!hasKv(env)) {
        return jsonResponse({ error: "not_ready", message: "服务端没有配置 KV，暂时不能投稿" }, 503, cors);
    }
    await purgeLegacySeedVideos(env);

    const login = session.payload.sub;
    const accounts = await loadAccounts(env);
    const account = accounts[login];
    if (!account) {
        return jsonResponse({ error: "not_found", message: "账户不存在" }, 404, cors);
    }

    const body = plainObject(await readJsonBody(request));
    const title = String(body.title || "").trim();
    const desc = String(body.desc || "").trim();
    const cat = String(body.cat || "").trim();
    const fileName = String(body.fileName || "").trim().slice(0, 120);
    const fileType = String(body.fileType || "").trim().slice(0, 80);
    const fileSize = Math.round(Number(body.fileSize) || 0);
    const durSeconds = parseVideoDuration(body.durSeconds !== undefined ? body.durSeconds : body.dur);
    const tags = Array.isArray(body.tags)
        ? Array.from(new Set(body.tags.map((item) => String(item || "").trim()).filter(Boolean))).slice(0, VIDEO_TAG_MAX)
        : [];
    const declarations = Array.isArray(body.declarations)
        ? Array.from(new Set(body.declarations.map((item) => String(item || "").trim())))
            .filter((item) => VIDEO_DECLARATIONS.has(item))
        : [];

    if (title.length < 2 || title.length > VIDEO_TITLE_MAX) {
        return jsonResponse({ error: "bad_request", message: `标题需要 2-${VIDEO_TITLE_MAX} 个字` }, 400, cors);
    }
    if (desc.length > VIDEO_DESC_MAX) {
        return jsonResponse({ error: "bad_request", message: `简介最长 ${VIDEO_DESC_MAX} 个字` }, 400, cors);
    }
    if (tags.some((tag) => tag.length > VIDEO_TAG_LEN)) {
        return jsonResponse({ error: "bad_request", message: `每个标签最长 ${VIDEO_TAG_LEN} 个字` }, 400, cors);
    }
    if (!VIDEO_CATEGORIES.has(cat)) {
        return jsonResponse({ error: "bad_request", message: "分区不存在" }, 400, cors);
    }
    if (!fileName) {
        return jsonResponse({ error: "bad_request", message: "缺少文件名" }, 400, cors);
    }
    const limits = videoLimits(env);
    if (fileSize <= 0 || fileSize > limits.maxBytes) {
        return jsonResponse({
            error: "payload_too_large",
            message: `视频文件不能超过 ${videoSizeLabel(limits.maxBytes)}`
        }, 413, cors);
    }
    if (durSeconds > VIDEO_MAX_DURATION_SECONDS) {
        return jsonResponse({
            error: "bad_request",
            message: `视频时长不能超过 ${Math.round(VIDEO_MAX_DURATION_SECONDS / 3600)} 小时`
        }, 400, cors);
    }

    const now = Date.now();
    const meta = {
        id: newVideoId(),
        title,
        desc,
        tags,
        cat,
        original: body.original !== false,
        declarations,
        fileName,
        fileType,
        fileSize,
        dur: formatVideoDuration(durSeconds),
        durSeconds,
        owner: login,
        ownerName: chatDisplayName(accounts, login),
        status: "draft",
        views: 0,
        baseLikes: 0,
        likes: [],
        coins: [],
        coinCents: 0,
        commentCount: 0,
        at: now,
        time: shanghaiTimestamp(now)
    };

    await saveVideoMeta(env, meta);
    const index = await readVideoIndex(env);
    await writeVideoIndex(env, [meta.id, ...index.filter((item) => item !== meta.id)]);

    return jsonResponse({
        ok: true,
        r2: limits.kind === "r2",
        storage: limits.kind,
        chunkBytes: limits.chunkBytes,
        maxBytes: limits.maxBytes,
        maxDurationSeconds: VIDEO_MAX_DURATION_SECONDS,
        video: videoView(meta, login, isPlatformAdmin(env, login))
    }, 201, cors);
}

/* 一次请求传完整个文件：R2 绑定后走 R2.put，没绑定就退回 KV */

async function handleVideoFileUpload(request, env, cors, id) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    if (!hasKv(env)) {
        return jsonResponse({ error: "not_ready", message: "服务端没有配置 KV，暂时不能投稿" }, 503, cors);
    }

    const meta = await readVideoMeta(env, id);
    if (!meta || !meta.id) {
        return jsonResponse({ error: "not_found", message: "视频不存在" }, 404, cors);
    }
    const login = session.payload.sub;
    if (meta.owner !== login && !isPlatformAdmin(env, login)) {
        return jsonResponse({ error: "forbidden", message: "不能给别人上传视频文件" }, 403, cors);
    }
    if (meta.status !== "draft") {
        return jsonResponse({ error: "conflict", message: "这个视频已经上传过文件了" }, 409, cors);
    }

    const limits = videoLimits(env);
    const github = videoGithub(env);

    const declared = Number(request.headers.get("content-length") || 0);
    if (declared > limits.maxBytes) {
        return jsonResponse({
            error: "payload_too_large",
            message: `视频不能超过 ${videoSizeLabel(limits.maxBytes)}`
        }, 413, cors);
    }

    let buffer;
    try {
        buffer = await request.arrayBuffer();
    } catch (error) {
        return jsonResponse({ error: "bad_request", message: "读取视频内容失败" }, 400, cors);
    }
    if (!buffer || buffer.byteLength === 0) {
        return jsonResponse({ error: "bad_request", message: "视频内容为空" }, 400, cors);
    }
    if (buffer.byteLength > limits.maxBytes) {
        return jsonResponse({
            error: "payload_too_large",
            message: `视频不能超过 ${videoSizeLabel(limits.maxBytes)}`
        }, 413, cors);
    }

    const fileType = String(request.headers.get("content-type") || meta.fileType || "application/octet-stream")
        .split(";")[0].trim().slice(0, 80) || "application/octet-stream";

    const bucket = videoBucket(env);
    let ghReleaseId = 0;
    try {
        if (bucket) {
            await bucket.put(videoFileKey(id), buffer, { httpMetadata: { contentType: fileType } });
        } else if (github) {
            ghReleaseId = await ghCreateRelease(github, id);
            const part = await ghUploadPart(github, ghReleaseId, 1, buffer);
            meta.gh = { releaseId: ghReleaseId, parts: [{ n: 1, id: part.assetId, size: part.size }] };
            meta.chunkCount = 1;
            meta.chunkBytes = part.size || buffer.byteLength;
        } else {
            await env.ACCOUNTS_KV.put(videoFileKey(id), buffer);
        }
    } catch (error) {
        if (github && ghReleaseId) {
            await ghDeleteRelease(github, ghReleaseId);
        }
        await env.ACCOUNTS_KV.delete(videoMetaKey(id));
        const index = await readVideoIndex(env);
        await writeVideoIndex(env, index.filter((item) => item !== id));
        return jsonResponse({
            error: "storage_failed",
            message: bucket
                ? "文件没有保存成功，请重试或改用分片上传"
                : `文件没有保存成功（${error && error.message ? error.message : "存储不可用"}），请重试或改用分片上传`
        }, 507, cors);
    }

    meta.fileType = fileType;
    meta.fileSize = buffer.byteLength;
    meta.status = "pending";
    meta.storage = bucket ? "r2" : (github ? "gh" : "kv");
    await saveVideoMeta(env, meta);

    return jsonResponse({
        ok: true,
        video: videoView(meta, login, isPlatformAdmin(env, login))
    }, 200, cors);
}

/* 1.7.1：分片上传（R2 multipart），支持 5 GB */

function videoUploadState(meta) {
    const state = meta && meta.upload && typeof meta.upload === "object" ? meta.upload : null;
    return state && state.id ? state : null;
}

async function handleVideoUploadStart(request, env, cors, id) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const bucket = videoBucket(env);
    const github = bucket ? null : videoGithub(env);

    const meta = await readVideoMeta(env, id);
    if (!meta || !meta.id) {
        return jsonResponse({ error: "not_found", message: "视频不存在" }, 404, cors);
    }
    const login = session.payload.sub;
    if (meta.owner !== login && !isPlatformAdmin(env, login)) {
        return jsonResponse({ error: "forbidden", message: "不能给别人上传视频文件" }, 403, cors);
    }
    if (meta.status !== "draft") {
        return jsonResponse({ error: "conflict", message: "这个视频已经上传过文件了" }, 409, cors);
    }

    // 上一次没传完的分片先清掉（R2 multipart / GitHub 草稿 release / KV 分块）
    const existing = videoUploadState(meta);
    if (existing) {
        if (bucket && existing.id !== "kv" && existing.id !== "gh") {
            try {
                await bucket.resumeMultipartUpload(videoFileKey(id), existing.id).abort();
            } catch (error) {
                /* 旧的分片上传可能已经失效 */
            }
        }
        if (github && existing.id === "gh" && Number(existing.releaseId)) {
            await ghDeleteRelease(github, Number(existing.releaseId));
        }
        if (existing.id === "kv") {
            for (const part of Array.isArray(existing.parts) ? existing.parts : []) {
                await env.ACCOUNTS_KV.delete(videoChunkKey(id, Number(part.n)));
            }
        }
    }

    let uploadId = "";
    let releaseId = 0;
    if (bucket) {
        try {
            const upload = await bucket.createMultipartUpload(videoFileKey(id), {
                httpMetadata: { contentType: meta.fileType || "application/octet-stream" }
            });
            uploadId = upload.uploadId;
        } catch (error) {
            uploadId = "";
        }
    }
    if (!uploadId && github) {
        try {
            releaseId = await ghCreateRelease(github, id);
            uploadId = "gh";
        } catch (error) {
            uploadId = "";
        }
    }
    if (!uploadId) {
        uploadId = "kv";
    }

    meta.upload = { id: uploadId, releaseId, parts: [], received: 0, at: Date.now() };
    await saveVideoMeta(env, meta);

    // 真回落到 KV 时不能用 GitHub 的 32 MB 分片（KV 单值上限约 25 MB）
    const chunked = uploadId === "gh";
    return jsonResponse({
        ok: true,
        uploadId,
        storage: chunked ? "gh" : (uploadId === "kv" ? "kv" : "r2"),
        chunkBytes: chunked ? VIDEO_GH_CHUNK_BYTES : VIDEO_CHUNK_BYTES,
        maxBytes: chunked ? VIDEO_GH_MAX_BYTES : VIDEO_MAX_BYTES,
        maxParts: VIDEO_MAX_PARTS
    }, 200, cors);
}

async function handleVideoUploadPart(request, env, cors, id, partNumber) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const meta = await readVideoMeta(env, id);
    if (!meta || !meta.id) {
        return jsonResponse({ error: "not_found", message: "视频不存在" }, 404, cors);
    }
    const login = session.payload.sub;
    if (meta.owner !== login && !isPlatformAdmin(env, login)) {
        return jsonResponse({ error: "forbidden", message: "不能给别人上传视频文件" }, 403, cors);
    }
    const upload = videoUploadState(meta);
    if (!upload) {
        return jsonResponse({ error: "conflict", message: "请先调用 /upload/start 开始分片上传" }, 409, cors);
    }

    const number = Math.round(Number(partNumber) || 0);
    if (number < 1 || number > VIDEO_MAX_PARTS) {
        return jsonResponse({ error: "bad_request", message: `分片序号需要在 1-${VIDEO_MAX_PARTS} 之间` }, 400, cors);
    }

    let buffer;
    try {
        buffer = await request.arrayBuffer();
    } catch (error) {
        return jsonResponse({ error: "bad_request", message: "读取分片内容失败" }, 400, cors);
    }
    if (!buffer || buffer.byteLength === 0) {
        return jsonResponse({ error: "bad_request", message: "分片内容为空" }, 400, cors);
    }
    const viaGithub = upload.id === "gh";
    const chunkBytes = viaGithub ? VIDEO_GH_CHUNK_BYTES : VIDEO_CHUNK_BYTES;
    const maxBytes = viaGithub ? VIDEO_GH_MAX_BYTES : VIDEO_MAX_BYTES;

    if (buffer.byteLength > chunkBytes) {
        return jsonResponse({
            error: "payload_too_large",
            message: `单个分片不能超过 ${videoSizeLabel(chunkBytes)}`
        }, 413, cors);
    }

    const parts = Array.isArray(upload.parts) ? upload.parts : [];
    const previous = parts.find((item) => Number(item.n) === number);
    const received = parts.reduce((sum, item) => sum + (Number(item.size) || 0), 0)
        - (previous ? Number(previous.size) || 0 : 0)
        + buffer.byteLength;
    if (received > maxBytes) {
        return jsonResponse({
            error: "payload_too_large",
            message: `视频不能超过 ${videoSizeLabel(maxBytes)}`
        }, 413, cors);
    }

    const bucket = videoBucket(env);
    const github = viaGithub ? videoGithub(env) : null;
    let etag = "";
    let assetId = 0;
    try {
        if (bucket && upload.id !== "kv" && upload.id !== "gh") {
            const part = await bucket
                .resumeMultipartUpload(videoFileKey(id), upload.id)
                .uploadPart(number, buffer);
            etag = part.etag;
        } else if (viaGithub) {
            const releaseId = Number(upload.releaseId) || 0;
            if (!github || !releaseId) {
                return jsonResponse({
                    error: "conflict",
                    message: "GitHub 存储的这次分片上传已经失效，请重新开始上传"
                }, 409, cors);
            }
            // 同一个分片重传：先删掉旧的资源，GitHub 里资源名不能重复
            if (previous && Number(previous.assetId)) {
                await ghDeleteAsset(github, Number(previous.assetId));
            }
            const part = await ghUploadPart(github, releaseId, number, buffer);
            assetId = part.assetId;
            etag = `gh-${assetId}`;
        } else {
            await env.ACCOUNTS_KV.put(videoChunkKey(id, number), buffer);
            etag = `kv-${buffer.byteLength}`;
        }
    } catch (error) {
        return jsonResponse({
            error: "storage_failed",
            message: `分片上传失败，请重试（${error && error.message ? error.message : "存储不可用"}）`
        }, 507, cors);
    }

    const next = parts.filter((item) => Number(item.n) !== number);
    next.push({ n: number, etag, size: buffer.byteLength, assetId });
    next.sort((left, right) => Number(left.n) - Number(right.n));

    upload.parts = next;
    upload.received = next.reduce((sum, item) => sum + (Number(item.size) || 0), 0);
    meta.upload = upload;
    meta.fileSize = upload.received;
    await saveVideoMeta(env, meta);

    return jsonResponse({
        ok: true,
        partNumber: number,
        etag,
        received: upload.received,
        maxBytes
    }, 200, cors);
}

async function handleVideoUploadComplete(request, env, cors, id) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const meta = await readVideoMeta(env, id);
    if (!meta || !meta.id) {
        return jsonResponse({ error: "not_found", message: "视频不存在" }, 404, cors);
    }
    const login = session.payload.sub;
    if (meta.owner !== login && !isPlatformAdmin(env, login)) {
        return jsonResponse({ error: "forbidden", message: "不能给别人上传视频文件" }, 403, cors);
    }
    const upload = videoUploadState(meta);
    if (!upload) {
        return jsonResponse({ error: "conflict", message: "还没有开始分片上传" }, 409, cors);
    }

    const rawParts = (Array.isArray(upload.parts) ? upload.parts : [])
        .filter((item) => Number(item.n) > 0)
        .sort((left, right) => Number(left.n) - Number(right.n));
    const parts = rawParts
        .map((item) => ({ partNumber: Number(item.n), etag: String(item.etag || "") }))
        .filter((item) => item.partNumber > 0 && item.etag);
    if (!parts.length) {
        return jsonResponse({ error: "bad_request", message: "还没有上传任何分片" }, 400, cors);
    }

    const kind = upload.id === "gh" ? "gh" : (upload.id === "kv" ? "kv" : "r2");
    if (kind === "kv") {
        // KV 分块：确认 1..N 连续
        for (let index = 1; index <= parts.length; index += 1) {
            const exists = await env.ACCOUNTS_KV.get(videoChunkKey(id, index));
            if (!exists) {
                return jsonResponse({
                    error: "bad_request",
                    message: `缺少第 ${index} 个分片，请重新上传`
                }, 400, cors);
            }
        }
    } else if (kind === "gh") {
        // GitHub 分片在各自上传时就已经落盘，这里只确认片号连续
        for (let index = 1; index <= rawParts.length; index += 1) {
            if (Number(rawParts[index - 1].n) !== index) {
                return jsonResponse({
                    error: "bad_request",
                    message: `缺少第 ${index} 个分片，请重新上传`
                }, 400, cors);
            }
        }
        meta.gh = {
            releaseId: Number(upload.releaseId) || 0,
            parts: rawParts.map((item) => ({
                n: Number(item.n),
                id: Number(item.assetId) || 0,
                size: Number(item.size) || 0
            }))
        };
    } else {
        const bucket = videoBucket(env);
        if (!bucket) {
            return jsonResponse({ error: "storage_failed", message: "R2 存储没有配置，请重新开始上传" }, 507, cors);
        }
        try {
            await bucket
                .resumeMultipartUpload(videoFileKey(id), upload.id)
                .complete(parts);
        } catch (error) {
            return jsonResponse({ error: "storage_failed", message: "合并分片失败，请重新上传" }, 507, cors);
        }
    }

    meta.fileSize = Number(upload.received) || meta.fileSize;
    meta.chunkCount = kind === "r2" ? 0 : parts.length;
    meta.chunkBytes = kind === "gh" ? VIDEO_GH_CHUNK_BYTES : VIDEO_CHUNK_BYTES;
    meta.storage = kind;
    meta.status = "pending";
    delete meta.upload;
    await saveVideoMeta(env, meta);

    return jsonResponse({
        ok: true,
        video: videoView(meta, login, isPlatformAdmin(env, login))
    }, 200, cors);
}

async function handleVideoUploadAbort(request, env, cors, id) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const meta = await readVideoMeta(env, id);
    if (!meta || !meta.id) {
        return jsonResponse({ error: "not_found", message: "视频不存在" }, 404, cors);
    }
    const login = session.payload.sub;
    if (meta.owner !== login && !isPlatformAdmin(env, login)) {
        return jsonResponse({ error: "forbidden", message: "不能操作别人的视频" }, 403, cors);
    }

    const upload = videoUploadState(meta);
    const bucket = videoBucket(env);
    const github = videoGithub(env);
    if (upload) {
        if (bucket && upload.id !== "kv" && upload.id !== "gh") {
            try {
                await bucket.resumeMultipartUpload(videoFileKey(id), upload.id).abort();
            } catch (error) {
                /* 可能已经失效 */
            }
        }
        if (github && upload.id === "gh" && Number(upload.releaseId)) {
            await ghDeleteRelease(github, Number(upload.releaseId));
        }
        if (upload.id === "kv") {
            for (const part of Array.isArray(upload.parts) ? upload.parts : []) {
                await env.ACCOUNTS_KV.delete(videoChunkKey(id, Number(part.n)));
            }
        }
        delete meta.upload;
        meta.fileSize = 0;
        await saveVideoMeta(env, meta);
    }

    return jsonResponse({ ok: true, aborted: Boolean(upload) }, 200, cors);
}

async function handleVideoDetail(request, env, cors, id) {
    await purgeLegacySeedVideos(env);
    const session = await requireSession(request, env, cors);
    const login = session.error ? "" : session.payload.sub;
    const isAdmin = login ? isPlatformAdmin(env, login) : false;

    const meta = await readVideoMeta(env, id);
    if (!meta || !meta.id) {
        return jsonResponse({ error: "not_found", message: "视频不存在或已下架" }, 404, cors);
    }
    if (!videoVisibleTo(meta, login, isAdmin)) {
        return jsonResponse({ error: "not_found", message: "视频不存在或已下架" }, 404, cors);
    }

    const followed = login ? new Set(await readVideoFollows(env, login)) : new Set();
    const followers = meta.owner ? await readVideoFollowers(env, meta.owner) : [];

    return jsonResponse({
        ok: true,
        video: videoView(meta, login, isAdmin, { followed, followers: followers.length }),
        comments: (await readVideoComments(env, id))
            .slice(-VIDEO_COMMENT_KEEP)
            .reverse()
            .map((item) => videoCommentView(item, login, isAdmin))
    }, 200, cors);
}

async function handleVideoReportMediaUpload(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    if (!hasKv(env)) {
        return jsonResponse({ error: "not_ready", message: "服务端没有配置 KV" }, 503, cors);
    }

    const declared = Number(request.headers.get("content-length") || 0);
    if (declared > VIDEO_REPORT_MEDIA_MAX_BYTES) {
        return jsonResponse({ error: "payload_too_large", message: "证据照片不能超过 4 MB" }, 413, cors);
    }

    let body;
    try {
        body = await request.arrayBuffer();
    } catch (error) {
        return jsonResponse({ error: "bad_request", message: "读取照片失败" }, 400, cors);
    }
    if (!body || !body.byteLength) {
        return jsonResponse({ error: "bad_request", message: "照片是空的" }, 400, cors);
    }
    if (body.byteLength > VIDEO_REPORT_MEDIA_MAX_BYTES) {
        return jsonResponse({ error: "payload_too_large", message: "证据照片不能超过 4 MB" }, 413, cors);
    }

    const rawName = String(request.headers.get("x-file-name") || "evidence");
    let name = "evidence";
    try {
        name = decodeURIComponent(rawName);
    } catch (error) {
        name = rawName;
    }
    name = name.replace(/[\r\n]+/g, " ").slice(0, 100) || "evidence";

    const declaredType = String(request.headers.get("content-type") || "")
        .split(";")[0]
        .trim()
        .toLowerCase();
    if (!CHAT_MEDIA_INLINE_TYPES.has(declaredType)) {
        return jsonResponse({ error: "bad_request", message: "证据只支持 PNG / JPG / GIF / WebP 图片" }, 400, cors);
    }

    const id = randomCode(9);
    const at = Date.now();
    const expiresAt = at + VIDEO_REPORT_MEDIA_TTL_SECONDS * 1000;
    const meta = {
        id,
        name,
        type: declaredType,
        size: body.byteLength,
        uploader: session.payload.sub,
        at,
        expiresAt
    };

    await env.ACCOUNTS_KV.put(videoReportMediaKey(id), body, { expirationTtl: VIDEO_REPORT_MEDIA_TTL_SECONDS });
    await env.ACCOUNTS_KV.put(videoReportMediaMetaKey(id), JSON.stringify(meta), {
        expirationTtl: VIDEO_REPORT_MEDIA_TTL_SECONDS
    });

    return jsonResponse({
        ok: true,
        media: { id, name, type: declaredType, size: body.byteLength, expiresAt }
    }, 201, cors);
}

async function handleVideoReportMediaGet(request, env, cors, id) {
    const session = await requireSessionOrToken(request, env, cors);
    if (session.error) {
        return session.error;
    }

    const meta = plainObject(await env.ACCOUNTS_KV.get(videoReportMediaMetaKey(id), "json"));
    if (!meta.id) {
        return jsonResponse({ error: "media_expired", message: "证据照片已过期（保留 30 天）" }, 410, cors);
    }
    const body = await env.ACCOUNTS_KV.get(videoReportMediaKey(id), "arrayBuffer");
    if (!body) {
        return jsonResponse({ error: "media_expired", message: "证据照片已过期（保留 30 天）" }, 410, cors);
    }

    return new Response(body, {
        status: 200,
        headers: {
            ...cors,
            "content-type": meta.type || "application/octet-stream",
            "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(meta.name || "evidence")}`,
            "x-content-type-options": "nosniff",
            "content-security-policy": "default-src 'none'; sandbox",
            "cache-control": "private, max-age=120"
        }
    });
}

async function handleVideoReportCreate(request, env, cors, id) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    if (!hasKv(env)) {
        return jsonResponse({ error: "not_ready", message: "服务端没有配置 KV" }, 503, cors);
    }

    const login = session.payload.sub;
    const isAdmin = isPlatformAdmin(env, login);
    const meta = await readVideoMeta(env, id);
    if (!meta || !meta.id || !videoVisibleTo(meta, login, isAdmin)) {
        return jsonResponse({ error: "not_found", message: "视频不存在或已下架" }, 404, cors);
    }
    if (meta.owner === login) {
        return jsonResponse({ error: "bad_request", message: "不能举报自己的视频" }, 400, cors);
    }

    const body = plainObject(await readJsonBody(request));
    const reason = String(body.reason || "").trim();
    const detail = String(body.detail || "").trim();
    if (!VIDEO_REPORT_REASONS.has(reason)) {
        return jsonResponse({ error: "bad_request", message: "请选择有效的举报理由" }, 400, cors);
    }
    if (detail.length > VIDEO_REPORT_DETAIL_MAX) {
        return jsonResponse({
            error: "bad_request",
            message: `补充文字最长 ${VIDEO_REPORT_DETAIL_MAX} 个字`
        }, 400, cors);
    }

    let evidence = null;
    const evidenceId = String(body.evidence || "").trim();
    if (evidenceId) {
        if (!VIDEO_REPORT_MEDIA_ID_PATTERN.test(evidenceId)) {
            return jsonResponse({ error: "bad_request", message: "证据照片 id 不合法" }, 400, cors);
        }
        const media = plainObject(await env.ACCOUNTS_KV.get(videoReportMediaMetaKey(evidenceId), "json"));
        if (!media.id) {
            return jsonResponse({ error: "bad_request", message: "证据照片已过期，请重新上传" }, 400, cors);
        }
        if (media.uploader !== login && !isAdmin) {
            return jsonResponse({ error: "forbidden", message: "不能使用别人上传的证据照片" }, 403, cors);
        }
        evidence = {
            id: media.id,
            name: media.name || "evidence",
            type: media.type || "application/octet-stream",
            size: Number(media.size) || 0
        };
    }

    const accounts = await loadAccounts(env);
    const reporterName = chatDisplayName(accounts, login);
    const at = Date.now();
    const report = {
        id: `rp_${randomCode(9)}`,
        videoId: id,
        videoTitle: meta.title || "",
        videoOwner: meta.owner || "",
        videoOwnerName: meta.ownerName || meta.owner || "",
        reporter: login,
        reporterName,
        reason,
        detail,
        evidence,
        status: "pending",
        at,
        time: shanghaiTimestamp(at)
    };

    const result = await withStoreLock(async () => {
        const reports = await readVideoReports(env);
        if (reports.some((item) => item.videoId === id && item.reporter === login && item.status === "pending")) {
            return {
                error: jsonResponse({
                    error: "already_reported",
                    message: "你已经举报过这个视频，管理员处理前不用重复提交"
                }, 409, cors)
            };
        }
        reports.push(report);
        await saveVideoReports(env, reports);
        return { report };
    });

    if (result.error) {
        return result.error;
    }

    return jsonResponse({ ok: true, report: videoReportView(result.report) }, 201, cors);
}

async function handleVideoReportList(request, env, cors) {
    const session = await requireAdmin(request, env, cors);
    if (session.error) {
        return session.error;
    }
    if (!hasKv(env)) {
        return jsonResponse({ error: "not_ready", message: "服务端没有配置 KV" }, 503, cors);
    }

    const reports = await readVideoReports(env);
    const sorted = reports.slice().sort((left, right) => {
        const leftPending = left.status === "pending" ? 0 : 1;
        const rightPending = right.status === "pending" ? 0 : 1;
        return leftPending - rightPending || (Number(right.at) || 0) - (Number(left.at) || 0);
    });

    return jsonResponse({
        ok: true,
        count: sorted.length,
        pending: sorted.filter((item) => item.status === "pending").length,
        reports: sorted.map(videoReportView)
    }, 200, cors);
}

async function handleVideoReportHandle(request, env, cors, reportId) {
    const session = await requireAdmin(request, env, cors);
    if (session.error) {
        return session.error;
    }
    if (!hasKv(env)) {
        return jsonResponse({ error: "not_ready", message: "服务端没有配置 KV" }, 503, cors);
    }

    const body = plainObject(await readJsonBody(request));
    const action = String(body.action || "").trim();
    if (action !== "remove" && action !== "dismiss") {
        return jsonResponse({ error: "bad_request", message: "action 只能是 remove 或 dismiss" }, 400, cors);
    }

    const result = await withStoreLock(async () => {
        const reports = await readVideoReports(env);
        const report = reports.find((item) => item.id === reportId);
        if (!report) {
            return { error: jsonResponse({ error: "not_found", message: "举报记录不存在" }, 404, cors) };
        }
        if (report.status !== "pending") {
            return { error: jsonResponse({ error: "already_handled", message: "这条举报已经处理过了" }, 409, cors) };
        }

        let removed = false;
        if (action === "remove") {
            const video = await readVideoMeta(env, report.videoId);
            if (video && video.id) {
                await removeVideoData(env, report.videoId, video);
                removed = true;
            }
        }

        report.status = action === "remove" ? "accepted" : "rejected";
        report.handledBy = session.payload.sub;
        report.handledByName = chatDisplayName(await loadAccounts(env), session.payload.sub);
        report.handledAt = Date.now();
        report.handledTime = shanghaiTimestamp(report.handledAt);
        await saveVideoReports(env, reports);
        return { report: videoReportView(report), removed };
    });

    if (result.error) {
        return result.error;
    }

    return jsonResponse({ ok: true, report: result.report, removed: result.removed }, 200, cors);
}

async function handleVideoFollowList(request, env, cors) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }

    const login = session.payload.sub;
    const accounts = await loadAccounts(env);
    const following = await readVideoFollows(env, login);
    const items = [];
    for (const owner of following) {
        const followers = await readVideoFollowers(env, owner);
        items.push({
            login: owner,
            name: chatDisplayName(accounts, owner),
            followers: followers.length
        });
    }

    return jsonResponse({
        ok: true,
        login,
        count: following.length,
        following,
        items
    }, 200, cors);
}

async function handleVideoFollowSet(request, env, cors, owner, follow) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }

    const login = session.payload.sub;
    const target = String(owner || "").trim();
    if (!LOGIN_NAME_PATTERN.test(target)) {
        return jsonResponse({ error: "bad_request", message: "UP 主登录名不合法" }, 400, cors);
    }
    if (target === login) {
        return jsonResponse({ error: "bad_request", message: "不能关注自己" }, 400, cors);
    }

    const accounts = await loadAccounts(env);
    if (!accounts[target]) {
        return jsonResponse({ error: "not_found", message: "UP 主不存在" }, 404, cors);
    }

    const result = await withStoreLock(async () => {
        const follows = await readVideoFollows(env, login);
        const followers = await readVideoFollowers(env, target);
        let changed = false;

        if (follow) {
            if (!follows.includes(target)) {
                if (follows.length >= VIDEO_FOLLOW_LIMIT) {
                    return {
                        error: jsonResponse(
                            { error: "follow_limit", message: `最多关注 ${VIDEO_FOLLOW_LIMIT} 位 UP 主` },
                            400,
                            cors
                        )
                    };
                }
                follows.push(target);
                changed = true;
            }
            if (!followers.includes(login)) {
                if (followers.length >= VIDEO_FOLLOWER_LIMIT) {
                    return {
                        error: jsonResponse(
                            { error: "follower_limit", message: "这位 UP 主的关注者已满" },
                            400,
                            cors
                        )
                    };
                }
                followers.push(login);
                changed = true;
            }
        } else {
            const followIndex = follows.indexOf(target);
            if (followIndex >= 0) {
                follows.splice(followIndex, 1);
                changed = true;
            }
            const followerIndex = followers.indexOf(login);
            if (followerIndex >= 0) {
                followers.splice(followerIndex, 1);
                changed = true;
            }
        }

        if (changed) {
            await saveVideoFollows(env, login, follows);
            await saveVideoFollowers(env, target, followers);
        }

        return {
            following: follows.includes(target),
            followers: followers.length
        };
    });

    if (result.error) {
        return result.error;
    }

    return jsonResponse({
        ok: true,
        owner: target,
        following: result.following,
        followers: result.followers
    }, 200, cors);
}

async function handleVideoFile(request, env, cors, id) {
    // 允许 ?token=：<video src> 没法带 Authorization 头
    const session = await requireSessionOrToken(request, env, cors);
    const login = session.error ? "" : session.payload.sub;
    const isAdmin = login ? isPlatformAdmin(env, login) : false;

    const meta = await readVideoMeta(env, id);
    if (!meta || !meta.id || !videoVisibleTo(meta, login, isAdmin)) {
        return jsonResponse({ error: "not_found", message: "视频不存在或已下架" }, 404, cors);
    }

    const bucket = videoBucket(env);
    // 之前存在 GitHub 上的视频，即使后来绑了 R2 也还是从 GitHub 读
    const bucketFile = bucket && meta.storage !== "gh" ? bucket : null;
    let total = Number(meta.fileSize) || 0;
    if (bucketFile && !total) {
        try {
            const head = await bucketFile.head(videoFileKey(id));
            total = head ? Number(head.size) || 0 : 0;
        } catch (error) {
            total = 0;
        }
    }

    const headers = { ...cors };
    headers["content-type"] = meta.fileType || "application/octet-stream";
    headers["accept-ranges"] = "bytes";
    headers["cache-control"] = "public, max-age=604800";
    headers["content-disposition"] = `inline; filename*=UTF-8''${encodeURIComponent(meta.fileName || `${id}.mp4`)}`;

    const range = videoByteRange(request.headers.get("range"), total);

    if (bucketFile) {
        let object;
        try {
            object = await bucketFile.get(
                videoFileKey(id),
                range ? { range: { offset: range.start, length: range.end - range.start + 1 } } : undefined
            );
        } catch (error) {
            object = null;
        }
        if (!object || !object.body) {
            return jsonResponse({ error: "no_file", message: "这个视频没有可播放的文件" }, 404, cors);
        }
        if (range) {
            headers["content-range"] = `bytes ${range.start}-${range.end}/${total}`;
            headers["content-length"] = String(range.end - range.start + 1);
            return new Response(object.body, { status: 206, headers });
        }
        headers["content-length"] = String(total || (Number(object.size) || 0));
        return new Response(object.body, { status: 200, headers });
    }

    // 1.7.2：GitHub Release 存储。每次只回一片，播放器会接着发下一个 Range
    const ghParts = meta.storage === "gh" && meta.gh && Array.isArray(meta.gh.parts)
        ? meta.gh.parts
            .filter((item) => Number(item.id) > 0 && Number(item.size) > 0)
            .sort((left, right) => Number(left.n) - Number(right.n))
        : [];
    if (ghParts.length) {
        const github = videoGithub(env);
        if (!github) {
            return jsonResponse({
                error: "storage_unavailable",
                message: "服务端没有配置 GitHub 存储，暂时不能播放"
            }, 503, cors);
        }
        const totalBytes = total || ghParts.reduce((sum, item) => sum + Number(item.size), 0);
        const start = range ? range.start : 0;
        let offset = 0;
        let index = 0;
        for (; index < ghParts.length; index += 1) {
            const length = Number(ghParts[index].size);
            if (start < offset + length) {
                break;
            }
            offset += length;
        }
        if (index >= ghParts.length || !totalBytes) {
            return jsonResponse({ error: "no_file", message: "这个视频的分片缺失，请重新上传" }, 404, cors);
        }

        const part = ghParts[index];
        const partEnd = offset + Number(part.size) - 1;
        const from = Math.max(0, start - offset);
        const to = (range ? Math.min(range.end, partEnd) : partEnd) - offset;
        const absoluteStart = offset + from;
        const absoluteEnd = offset + to;

        let upstream;
        try {
            upstream = await ghOpenAsset(github, Number(part.id), { start: from, end: to });
        } catch (error) {
            return jsonResponse({ error: "storage_failed", message: "读取视频失败，请稍后重试" }, 502, cors);
        }
        if (!upstream.ok || !upstream.body) {
            return jsonResponse({ error: "no_file", message: "这个视频的文件读取失败，请稍后重试" }, 404, cors);
        }

        headers["content-range"] = `bytes ${absoluteStart}-${absoluteEnd}/${totalBytes}`;
        headers["content-length"] = String(absoluteEnd - absoluteStart + 1);
        if (upstream.status === 206) {
            return new Response(upstream.body, { status: 206, headers });
        }
        return new Response(videoStreamSlice(upstream.body, from, to), { status: 206, headers });
    }

    // 没有 R2：优先读 KV 分块（video:chunk:<id>:<n>），老数据回落到单值 video:file:<id>
    const chunkCount = Number(meta.chunkCount) || 0;
    const chunkBytes = Number(meta.chunkBytes) || VIDEO_CHUNK_BYTES;

    if (chunkCount > 0 && total) {
        // 单次响应最多拼 3 块，避免把整部 5 GB 视频读进内存（Workers 128 MB 上限）
        const maxBytes = chunkBytes * 3;
        const start = range ? range.start : 0;
        let end = range ? range.end : Math.min(total - 1, chunkBytes - 1);
        if (end - start + 1 > maxBytes) {
            end = start + maxBytes - 1;
        }
        end = Math.min(end, total - 1);

        const firstChunk = Math.floor(start / chunkBytes);
        const lastChunk = Math.floor(end / chunkBytes);
        const pieces = [];
        let size = 0;
        for (let index = firstChunk; index <= lastChunk; index += 1) {
            const piece = await env.ACCOUNTS_KV.get(videoChunkKey(id, index + 1), "arrayBuffer");
            if (!piece) {
                return jsonResponse({ error: "no_file", message: "这个视频的分片缺失，请重新上传" }, 404, cors);
            }
            const base = index * chunkBytes;
            const from = Math.max(0, start - base);
            const to = Math.min(piece.byteLength, end - base + 1);
            const slice = piece.slice(from, to);
            pieces.push(slice);
            size += slice.byteLength;
        }

        const merged = new Uint8Array(size);
        let offset = 0;
        for (const slice of pieces) {
            merged.set(new Uint8Array(slice), offset);
            offset += slice.byteLength;
        }

        headers["content-range"] = `bytes ${start}-${start + size - 1}/${total}`;
        headers["content-length"] = String(size);
        return new Response(merged.buffer, { status: 206, headers });
    }

    const buffer = await env.ACCOUNTS_KV.get(videoFileKey(id), "arrayBuffer");
    if (!buffer || !buffer.byteLength) {
        return jsonResponse({ error: "no_file", message: "这个视频没有可播放的文件" }, 404, cors);
    }

    const size = buffer.byteLength;
    if (range) {
        const slice = buffer.slice(range.start, range.end + 1);
        headers["content-range"] = `bytes ${range.start}-${range.end}/${size}`;
        headers["content-length"] = String(slice.byteLength);
        return new Response(slice, { status: 206, headers });
    }

    headers["content-length"] = String(size);
    return new Response(buffer, { status: 200, headers });
}

async function removeVideoData(env, id, meta) {
    const upload = videoUploadState(meta);
    const bucket = videoBucket(env);
    if (upload && bucket) {
        try {
            await bucket.resumeMultipartUpload(videoFileKey(id), upload.id).abort();
        } catch (error) {
            /* 可能已经失效 */
        }
    }

    await removeVideoFile(env, id);
    await env.ACCOUNTS_KV.delete(videoMetaKey(id));
    await env.ACCOUNTS_KV.delete(videoCommentKey(id));
    const index = await readVideoIndex(env);
    await writeVideoIndex(env, index.filter((item) => item !== id));
}

async function handleVideoDelete(request, env, cors, id) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const meta = await readVideoMeta(env, id);
    if (!meta || !meta.id) {
        return jsonResponse({ error: "not_found", message: "视频不存在" }, 404, cors);
    }
    const login = session.payload.sub;
    if (meta.owner !== login && !isPlatformAdmin(env, login)) {
        return jsonResponse({ error: "forbidden", message: "只能删除自己投稿的视频" }, 403, cors);
    }

    await removeVideoData(env, id, meta);

    return jsonResponse({ ok: true, removed: id }, 200, cors);
}

async function handleVideoReview(request, env, cors, id, action) {
    const session = await requireAdmin(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const meta = await readVideoMeta(env, id);
    if (!meta || !meta.id) {
        return jsonResponse({ error: "not_found", message: "视频不存在" }, 404, cors);
    }
    meta.status = action === "approve" ? "published" : "rejected";
    meta.reviewedAt = Date.now();
    meta.reviewedBy = session.payload.sub;
    await saveVideoMeta(env, meta);

    return jsonResponse({
        ok: true,
        video: videoView(meta, session.payload.sub, true)
    }, 200, cors);
}

async function handleVideoLike(request, env, cors, id) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const meta = await readVideoMeta(env, id);
    if (!meta || !meta.id) {
        return jsonResponse({ error: "not_found", message: "视频不存在" }, 404, cors);
    }
    const login = session.payload.sub;
    if (!videoVisibleTo(meta, login, isPlatformAdmin(env, login))) {
        return jsonResponse({ error: "not_found", message: "视频不存在或已下架" }, 404, cors);
    }

    const likes = Array.isArray(meta.likes) ? meta.likes : [];
    const at = likes.indexOf(login);
    if (at >= 0) {
        likes.splice(at, 1);
    } else {
        likes.push(login);
    }
    meta.likes = likes;
    await saveVideoMeta(env, meta);

    return jsonResponse({
        ok: true,
        liked: at < 0,
        likes: (Number(meta.baseLikes) || 0) + likes.length
    }, 200, cors);
}

/* 1.7.1：投币。一个币 5.00 VTX，投给投稿人；取消投币不退钱、也不从投稿人账上扣回 */
async function handleVideoCoin(request, env, cors, id) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const login = session.payload.sub;
    const isAdmin = isPlatformAdmin(env, login);

    const meta = await readVideoMeta(env, id);
    if (!meta || !meta.id || !videoVisibleTo(meta, login, isAdmin)) {
        return jsonResponse({ error: "not_found", message: "视频不存在或已下架" }, 404, cors);
    }
    if (meta.status !== "published") {
        return jsonResponse({ error: "conflict", message: "视频还没通过审核，暂时不能投币" }, 409, cors);
    }

    const coins = Array.isArray(meta.coins) ? meta.coins : [];
    const owner = meta.owner || "";
    const cost = fromCents(VIDEO_COIN_CENTS);

    if (coins.includes(login)) {
        meta.coins = coins.filter((item) => item !== login);
        await saveVideoMeta(env, meta);
        return jsonResponse({
            ok: true,
            coined: false,
            coins: meta.coins.length,
            coinCents: Number(meta.coinCents) || 0,
            cost,
            refunded: false,
            message: `已取消投币（已经投出的 ${cost} VTX 不会退回，也不会从投稿人账上扣回）`
        }, 200, cors);
    }

    let accounts = null;
    try {
        accounts = await commitAccounts(env, (data) => {
            const payer = data[login];
            if (!payer) {
                throw new HttpError(404, "not_found", "账户不存在");
            }
            const payerBalance = toCents(payer.money) ?? 0;
            if (payerBalance < VIDEO_COIN_CENTS) {
                throw new HttpError(400, "insufficient_funds", `余额不足，投一个币需要 ${cost} VTX`);
            }
            const time = shanghaiTimestamp();
            const payerName = String(payer.username || login);

            payer.trades = Array.isArray(payer.trades) ? payer.trades : [];
            payer.trades.push({
                name: "投币",
                description: `《${meta.title}》投币`,
                time,
                from: payerName,
                to: meta.ownerName || owner,
                price: `-${cost}`
            });
            payer.money = addMoney(payer.money, -VIDEO_COIN_CENTS);

            const payee = owner && owner !== login ? data[owner] : null;
            if (payee) {
                payee.trades = Array.isArray(payee.trades) ? payee.trades : [];
                payee.trades.push({
                    name: "收到投币",
                    description: `《${meta.title}》收到 ${payerName} 的投币`,
                    time,
                    from: payerName,
                    to: String(payee.username || owner),
                    price: `+${cost}`
                });
                payee.money = addMoney(payee.money, VIDEO_COIN_CENTS);
            }

            return `投币：${payerName} → 《${meta.title}》${cost} VTX`;
        });
    } catch (error) {
        if (error instanceof HttpError) {
            return jsonResponse({ error: error.code, message: error.message }, error.status, cors);
        }
        return jsonResponse({
            error: "storage_failed",
            message: error && error.message ? error.message : "投币失败，请稍后重试"
        }, 503, cors);
    }

    meta.coins = [...coins, login];
    meta.coinCents = (Number(meta.coinCents) || 0) + VIDEO_COIN_CENTS;
    await saveVideoMeta(env, meta);

    return jsonResponse({
        ok: true,
        coined: true,
        coins: meta.coins.length,
        coinCents: meta.coinCents,
        cost,
        account: accounts && accounts[login] ? publicAccount(accounts[login]) : null,
        ownerMoney: owner && accounts && accounts[owner] ? publicAccount(accounts[owner]).money : ""
    }, 200, cors);
}

async function handleVideoView(request, env, cors, id) {
    const meta = await readVideoMeta(env, id);
    if (!meta || !meta.id) {
        return jsonResponse({ error: "not_found", message: "视频不存在" }, 404, cors);
    }
    meta.views = (Number(meta.views) || 0) + 1;
    await saveVideoMeta(env, meta);
    return jsonResponse({ ok: true, views: meta.views }, 200, cors);
}

async function handleVideoComments(request, env, cors, id) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const meta = await readVideoMeta(env, id);
    if (!meta || !meta.id) {
        return jsonResponse({ error: "not_found", message: "视频不存在" }, 404, cors);
    }
    if (!videoVisibleTo(meta, session.payload.sub, isPlatformAdmin(env, session.payload.sub))) {
        return jsonResponse({ error: "not_found", message: "视频不存在或已下架" }, 404, cors);
    }

    const body = plainObject(await readJsonBody(request));
    const text = String(body.text || "").trim();
    if (!text || text.length > VIDEO_COMMENT_MAX) {
        return jsonResponse({ error: "bad_request", message: `评论需要 1-${VIDEO_COMMENT_MAX} 个字` }, 400, cors);
    }

    const accounts = await loadAccounts(env);
    const login = session.payload.sub;
    const list = await readVideoComments(env, id);
    /* 3.1.0：评论区里的站内链接自动变成分享卡片 */
    const card = await resolveTextCard(env, text, socialBase(env, new URL(request.url).origin));
    const comment = {
        id: `c_${randomCode(8).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 10)}`,
        user: login,
        userName: chatDisplayName(accounts, login),
        text,
        card,
        at: Date.now(),
        likes: [],
        baseLikes: 0
    };
    list.push(comment);
    await saveVideoComments(env, id, list);
    meta.commentCount = list.length;
    await saveVideoMeta(env, meta);

    return jsonResponse({
        ok: true,
        comment: videoCommentView(comment, login, isPlatformAdmin(env, login)),
        count: list.length
    }, 201, cors);
}

async function handleVideoCommentLike(request, env, cors, id, commentId) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const login = session.payload.sub;
    const list = await readVideoComments(env, id);
    const index = list.findIndex((item) => item.id === commentId);
    if (index < 0) {
        return jsonResponse({ error: "not_found", message: "评论不存在" }, 404, cors);
    }
    const comment = list[index];
    const likes = Array.isArray(comment.likes) ? comment.likes : [];
    const at = likes.indexOf(login);
    if (at >= 0) {
        likes.splice(at, 1);
    } else {
        likes.push(login);
    }
    comment.likes = likes;
    list[index] = comment;
    await saveVideoComments(env, id, list);

    const meta = await readVideoMeta(env, id);
    return jsonResponse({
        ok: true,
        comment: videoCommentView(comment, login, isPlatformAdmin(env, login)),
        likes: (Number(comment.baseLikes) || 0) + likes.length,
        count: Number(meta && meta.commentCount) || list.length
    }, 200, cors);
}

async function handleVideoCommentDelete(request, env, cors, id, commentId) {
    const session = await requireSession(request, env, cors);
    if (session.error) {
        return session.error;
    }
    const login = session.payload.sub;
    const isAdmin = isPlatformAdmin(env, login);
    const list = await readVideoComments(env, id);
    const target = list.find((item) => item.id === commentId);
    if (!target) {
        return jsonResponse({ error: "not_found", message: "评论不存在" }, 404, cors);
    }
    if (target.user !== login && !isAdmin) {
        return jsonResponse({ error: "forbidden", message: "只能删除自己的评论" }, 403, cors);
    }
    const next = list.filter((item) => item.id !== commentId);
    await saveVideoComments(env, id, next);
    const meta = await readVideoMeta(env, id);
    if (meta && meta.id) {
        meta.commentCount = next.length;
        await saveVideoMeta(env, meta);
    }
    return jsonResponse({ ok: true, removed: commentId, count: next.length }, 200, cors);
}

async function routeVideos(request, env, cors) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    if (path === "/api/videos" || path === "/api/videos/") {
        if (method === "GET") {
            return await handleVideoList(request, env, cors);
        }
        if (method === "POST") {
            return await handleVideoCreate(request, env, cors);
        }
        return jsonResponse({ error: "method_not_allowed", message: "不支持的方法" }, 405, cors);
    }

    if (path === "/api/videos/status" && method === "GET") {
        const limits = videoLimits(env);
        return jsonResponse({
            ok: true,
            version: VIDEO_VERSION,
            enabled: hasKv(env),
            r2: limits.kind === "r2",
            storage: limits.kind === "kv" ? "kv-chunks" : limits.kind,
            chunked: true,
            maxBytes: limits.maxBytes,
            maxDurationSeconds: VIDEO_MAX_DURATION_SECONDS,
            chunkBytes: limits.chunkBytes,
            coinCents: VIDEO_COIN_CENTS,
            categories: Array.from(VIDEO_CATEGORIES),
            declarations: Array.from(VIDEO_DECLARATIONS)
        }, 200, cors);
    }

    let match;

    if (path === "/api/videos/reports" && method === "GET") {
        return await handleVideoReportList(request, env, cors);
    }

    if (path === "/api/videos/reports/media" && method === "POST") {
        return await handleVideoReportMediaUpload(request, env, cors);
    }

    match = path.match(/^\/api\/videos\/reports\/media\/([^/]+)$/);
    if (match) {
        const mediaId = decodeURIComponent(match[1]);
        if (method !== "GET") {
            return jsonResponse({ error: "method_not_allowed", message: "不支持的方法" }, 405, cors);
        }
        if (!VIDEO_REPORT_MEDIA_ID_PATTERN.test(mediaId)) {
            return jsonResponse({ error: "bad_request", message: "证据照片 id 不合法" }, 400, cors);
        }
        return await handleVideoReportMediaGet(request, env, cors, mediaId);
    }

    match = path.match(/^\/api\/videos\/reports\/([^/]+)\/handle$/);
    if (match) {
        const reportId = decodeURIComponent(match[1]);
        if (method !== "POST") {
            return jsonResponse({ error: "method_not_allowed", message: "不支持的方法" }, 405, cors);
        }
        if (!VIDEO_REPORT_ID_PATTERN.test(reportId)) {
            return jsonResponse({ error: "bad_request", message: "举报 id 不合法" }, 400, cors);
        }
        return await handleVideoReportHandle(request, env, cors, reportId);
    }

    match = path.match(/^\/api\/videos\/([^/]+)\/report$/);
    if (match) {
        if (method !== "POST") {
            return jsonResponse({ error: "method_not_allowed", message: "不支持的方法" }, 405, cors);
        }
        const id = decodeURIComponent(match[1]);
        if (!VIDEO_ID_PATTERN.test(id)) {
            return jsonResponse({ error: "bad_request", message: "视频 id 不合法" }, 400, cors);
        }
        return await handleVideoReportCreate(request, env, cors, id);
    }

    if (path === "/api/videos/follows" && method === "GET") {
        return await handleVideoFollowList(request, env, cors);
    }

    match = path.match(/^\/api\/videos\/follows\/([^/]+)$/);
    if (match) {
        const owner = decodeURIComponent(match[1]);
        if (method === "POST") {
            return await handleVideoFollowSet(request, env, cors, owner, true);
        }
        if (method === "DELETE") {
            return await handleVideoFollowSet(request, env, cors, owner, false);
        }
        return jsonResponse({ error: "method_not_allowed", message: "不支持的方法" }, 405, cors);
    }

    match = path.match(/^\/api\/videos\/([^/]+)\/upload\/(start|complete|abort)$/);
    if (match && method === "POST") {
        const id = decodeURIComponent(match[1]);
        if (match[2] === "start") {
            return await handleVideoUploadStart(request, env, cors, id);
        }
        if (match[2] === "complete") {
            return await handleVideoUploadComplete(request, env, cors, id);
        }
        return await handleVideoUploadAbort(request, env, cors, id);
    }

    match = path.match(/^\/api\/videos\/([^/]+)\/upload\/(\d+)$/);
    if (match) {
        if (method === "PUT" || method === "POST") {
            return await handleVideoUploadPart(request, env, cors, decodeURIComponent(match[1]), match[2]);
        }
        return jsonResponse({ error: "method_not_allowed", message: "不支持的方法" }, 405, cors);
    }

    match = path.match(/^\/api\/videos\/([^/]+)\/coin$/);
    if (match) {
        if (method === "POST") {
            return await handleVideoCoin(request, env, cors, decodeURIComponent(match[1]));
        }
        return jsonResponse({ error: "method_not_allowed", message: "不支持的方法" }, 405, cors);
    }

    match = path.match(/^\/api\/videos\/([^/]+)\/(file|view|comments)$/);
    if (match) {
        const id = decodeURIComponent(match[1]);
        const action = match[2];
        if (action === "file") {
            if (method === "GET") {
                return await handleVideoFile(request, env, cors, id);
            }
            if (method === "PUT" || method === "POST") {
                return await handleVideoFileUpload(request, env, cors, id);
            }
        }
        if (action === "view" && method === "POST") {
            return await handleVideoView(request, env, cors, id);
        }
        if (action === "comments") {
            if (method === "POST") {
                return await handleVideoComments(request, env, cors, id);
            }
        }
        return jsonResponse({ error: "method_not_allowed", message: "不支持的方法" }, 405, cors);
    }

    match = path.match(/^\/api\/videos\/([^/]+)\/comments\/([^/]+)$/);
    if (match) {
        const id = decodeURIComponent(match[1]);
        const commentId = decodeURIComponent(match[2]);
        if (method === "DELETE") {
            return await handleVideoCommentDelete(request, env, cors, id, commentId);
        }
        return jsonResponse({ error: "method_not_allowed", message: "不支持的方法" }, 405, cors);
    }

    match = path.match(/^\/api\/videos\/([^/]+)\/comments\/([^/]+)\/like$/);
    if (match) {
        if (method === "POST") {
            return await handleVideoCommentLike(request, env, cors, decodeURIComponent(match[1]), decodeURIComponent(match[2]));
        }
        return jsonResponse({ error: "method_not_allowed", message: "不支持的方法" }, 405, cors);
    }

    match = path.match(/^\/api\/videos\/([^/]+)\/like$/);
    if (match && method === "POST") {
        return await handleVideoLike(request, env, cors, decodeURIComponent(match[1]));
    }

    match = path.match(/^\/api\/videos\/([^/]+)\/(approve|reject)$/);
    if (match && method === "POST") {
        return await handleVideoReview(request, env, cors, decodeURIComponent(match[1]), match[2]);
    }

    match = path.match(/^\/api\/videos\/([^/]+)$/);
    if (match) {
        const id = decodeURIComponent(match[1]);
        if (method === "GET") {
            return await handleVideoDetail(request, env, cors, id);
        }
        if (method === "DELETE") {
            return await handleVideoDelete(request, env, cors, id);
        }
        return jsonResponse({ error: "method_not_allowed", message: "不支持的方法" }, 405, cors);
    }

    return jsonResponse({ error: "not_found", message: "接口不存在" }, 404, cors);
}

async function routeChat(request, env, cors) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    if (path === "/api/chat/status" && method === "GET") {
        return await handleChatStatus(request, env, cors);
    }

    if (path === "/api/chat/ws" && method === "GET") {
        return await handleChatSocket(request, env, cors);
    }

    if (path === "/api/chat/conversations" && method === "GET") {
        return await handleChatConversations(request, env, cors);
    }

    if (path === "/api/chat/conversations/direct" && method === "POST") {
        return await handleChatDirect(request, env, cors);
    }

    if (path === "/api/chat/conversations/group" && method === "POST") {
        return await handleChatCreateGroup(request, env, cors);
    }

    if (path === "/api/chat/search" && method === "GET") {
        return await handleChatSearch(request, env, cors);
    }

    if (path === "/api/chat/users" && method === "GET") {
        return await handleChatUsers(request, env, cors);
    }

    if (path === "/api/chat/contacts" && method === "GET") {
        return await handleChatContacts(request, env, cors);
    }

    /* 1.0.0：UID 找号、群号、建群邀请码 */
    let match;

    match = path.match(/^\/api\/chat\/users\/uid\/([^/]+)$/);
    if (match && method === "GET") {
        return await handleChatUserByUid(request, env, cors, decodeURIComponent(match[1]));
    }

    if (path === "/api/chat/groups/lookup" && method === "GET") {
        return await handleChatGroupLookup(request, env, cors);
    }

    if (path === "/api/chat/groups/join" && method === "POST") {
        return await handleChatGroupJoinByNumber(request, env, cors);
    }

    if (path === "/api/chat/invites") {
        if (method === "POST") {
            return await handleChatInviteCreate(request, env, cors);
        }
    }

    if (path === "/api/chat/invites/current" && method === "GET") {
        return await handleChatInviteCurrent(request, env, cors);
    }

    match = path.match(/^\/api\/chat\/invites\/([^/]+)(?:\/(join|leave|close))?$/);
    if (match) {
        const code = inviteCodeMatches(decodeURIComponent(match[1]));
        if (!code) {
            return jsonResponse({ error: "bad_request", message: "邀请码只能是 4 位或 8 位数字" }, 400, cors);
        }
        const action = match[2] || "";
        if (!action && method === "GET") {
            return await handleChatInviteDetail(request, env, cors, code);
        }
        if (!action && method === "DELETE") {
            return await handleChatInviteCancel(request, env, cors, code);
        }
        if (action === "join" && method === "POST") {
            return await handleChatInviteJoin(request, env, cors, code);
        }
        if (action === "leave" && method === "POST") {
            return await handleChatInviteLeave(request, env, cors, code);
        }
        if (action === "close" && method === "POST") {
            return await handleChatInviteClose(request, env, cors, code);
        }
    }

    if (path === "/api/chat/friends/requests" && method === "POST") {
        return await handleChatFriendRequest(request, env, cors);
    }

    if (path === "/api/chat/blocks" && method === "POST") {
        return await handleChatBlock(request, env, cors);
    }

    if (path === "/api/chat/media") {
        if (method === "POST") {
            return await handleChatMediaUpload(request, env, cors);
        }
    }

    if (path === "/api/chat/nearby" && method === "POST") {
        return await handleChatNearby(request, env, cors);
    }

    if (path === "/api/chat/messages") {
        if (method === "GET" || method === "POST") {
            return await handleChatRoomCompat(request, env, cors);
        }
    }

    if (path === "/api/chat/admin/conversations" && method === "GET") {
        return await handleChatAdminConversations(request, env, cors);
    }

    if (path === "/api/chat/admin/public-groups") {
        if (method === "GET") {
            return await handleChatAdminPublicGroups(request, env, cors);
        }
        if (method === "POST") {
            return await handleChatAdminCreatePublicGroup(request, env, cors);
        }
    }

    match = path.match(/^\/api\/chat\/admin\/public-groups\/([^/]+)$/);
    if (match) {
        const id = chatConversationId(decodeURIComponent(match[1]));
        if (!id) {
            return jsonResponse({ error: "bad_request", message: "频道 id 不合法" }, 400, cors);
        }
        if (method === "PATCH" || method === "PUT") {
            return await handleChatAdminUpdatePublicGroup(request, env, cors, id);
        }
        if (method === "DELETE") {
            return await handleChatAdminDeletePublicGroup(request, env, cors, id);
        }
    }

    match = path.match(/^\/api\/chat\/conversations\/([^/]+)\/uno$/);
    if (match && method === "POST") {
        const id = chatConversationId(decodeURIComponent(match[1]));
        if (!id) {
            return jsonResponse({ error: "bad_request", message: "会话 id 不合法" }, 400, cors);
        }
        return await handleChatUnoInvite(request, env, cors, id);
    }

    match = path.match(/^\/api\/chat\/conversations\/([^/]+)\/records$/);
    if (match && method === "POST") {
        const id = chatConversationId(decodeURIComponent(match[1]));
        if (!id) {
            return jsonResponse({ error: "bad_request", message: "会话 id 不合法" }, 400, cors);
        }
        return await handleChatRecordCreate(request, env, cors, id);
    }

    match = path.match(/^\/api\/chat\/records\/([^/]+)$/);
    if (match) {
        const recordId = decodeURIComponent(match[1]);
        if (method === "GET") {
            return await handleChatRecordGet(request, env, cors, recordId);
        }
        if (method === "DELETE") {
            return await handleChatRecordDelete(request, env, cors, recordId);
        }
    }

    match = path.match(/^\/api\/chat\/conversations\/([^/]+)\/messages$/);
    if (match) {
        const id = chatConversationId(decodeURIComponent(match[1]));
        if (!id) {
            return jsonResponse({ error: "bad_request", message: "会话 id 不合法" }, 400, cors);
        }
        if (method === "GET") {
            return await handleChatMessagesList(request, env, cors, id);
        }
        if (method === "POST") {
            return await handleChatSend(request, env, cors, id);
        }
    }

    match = path.match(/^\/api\/chat\/conversations\/([^/]+)\/redpackets$/);
    if (match && method === "POST") {
        const id = chatConversationId(decodeURIComponent(match[1]));
        if (!id) {
            return jsonResponse({ error: "bad_request", message: "会话 id 不合法" }, 400, cors);
        }
        return await handleChatRedPacketCreate(request, env, cors, id);
    }

    match = path.match(/^\/api\/chat\/messages\/([^/]+)\/redpacket(?:\/(grab|refund))?$/);
    if (match) {
        const messageId = decodeURIComponent(match[1]);
        if (!CHAT_MESSAGE_ID_PATTERN.test(messageId)) {
            return jsonResponse({ error: "bad_request", message: "消息 id 不合法" }, 400, cors);
        }
        const action = match[2] || "";
        if (!action && method === "GET") {
            return await handleChatRedPacketDetail(request, env, cors, messageId);
        }
        if (action === "grab" && method === "POST") {
            return await handleChatRedPacketGrab(request, env, cors, messageId);
        }
        if (action === "refund" && method === "POST") {
            return await handleChatRedPacketRefund(request, env, cors, messageId);
        }
    }

    match = path.match(/^\/api\/chat\/conversations\/([^/]+)\/transfers$/);
    if (match && method === "POST") {
        const id = chatConversationId(decodeURIComponent(match[1]));
        if (!id) {
            return jsonResponse({ error: "bad_request", message: "会话 id 不合法" }, 400, cors);
        }
        return await handleChatTransferCreate(request, env, cors, id);
    }

    match = path.match(/^\/api\/chat\/messages\/([^/]+)\/transfer(?:\/(claim|refund))?$/);
    if (match) {
        const messageId = decodeURIComponent(match[1]);
        if (!CHAT_MESSAGE_ID_PATTERN.test(messageId)) {
            return jsonResponse({ error: "bad_request", message: "消息 id 不合法" }, 400, cors);
        }
        const action = match[2] || "";
        if (action === "claim" && method === "POST") {
            return await handleChatTransferClaim(request, env, cors, messageId);
        }
        if (action === "refund" && method === "POST") {
            return await handleChatTransferRefund(request, env, cors, messageId);
        }
    }

    match = path.match(/^\/api\/chat\/conversations\/([^/]+)\/(read|typing|settings|clear|leave|members|owner|admins|announcement|me|join)$/);
    if (match) {
        const id = chatConversationId(decodeURIComponent(match[1]));
        const action = match[2];
        if (!id) {
            return jsonResponse({ error: "bad_request", message: "会话 id 不合法" }, 400, cors);
        }
        if (action === "read" && method === "POST") {
            return await handleChatRead(request, env, cors, id);
        }
        if (action === "typing" && method === "POST") {
            return await handleChatTyping(request, env, cors, id);
        }
        if (action === "settings" && method === "POST") {
            return await handleChatSettings(request, env, cors, id);
        }
        if (action === "clear" && method === "POST") {
            return await handleChatClear(request, env, cors, id);
        }
        if (action === "leave" && method === "POST") {
            return await handleChatLeave(request, env, cors, id);
        }
        if (action === "members" && method === "POST") {
            return await handleChatAddMembers(request, env, cors, id);
        }
        if (action === "owner" && method === "POST") {
            return await handleChatTransferOwner(request, env, cors, id);
        }
        if (action === "admins" && method === "POST") {
            return await handleChatAdmins(request, env, cors, id, "", false);
        }
        if (action === "announcement" && method === "PUT") {
            return await handleChatAnnouncement(request, env, cors, id);
        }
        if (action === "me" && method === "PATCH") {
            return await handleChatMemberAlias(request, env, cors, id);
        }
        if (action === "join" && method === "POST") {
            const session = await requireSession(request, env, cors);
            if (session.error) {
                return session.error;
            }
            const guard = chatGuard(env, cors);
            if (guard) {
                return guard;
            }
            const conv = await readConversation(env, id);
            if (!conv) {
                return jsonResponse({ error: "not_found", message: "会话不存在" }, 404, cors);
            }
            const login = session.payload.sub;
            if (!conv.public && !chatMemberOf(conv, login)) {
                return chatNotAMember(cors);
            }
            await withStoreLock(async () => {
                const record = await loadChatUser(env, login);
                const entry = chatEntry(record, id);
                if (entry) {
                    entry.hidden = false;
                } else {
                    record.conversations.push({
                        id,
                        pinned: false,
                        muted: false,
                        joinedAt: shanghaiTimestamp(),
                        lastRead: 0,
                        clearedAt: 0,
                        hidden: false
                    });
                }
                await saveChatUser(env, login, record);
            });
            return jsonResponse({ ok: true, conversation: id, joined: true }, 200, cors);
        }
    }

    match = path.match(/^\/api\/chat\/conversations\/([^/]+)\/members\/([^/]+)$/);
    if (match && method === "DELETE") {
        const id = chatConversationId(decodeURIComponent(match[1]));
        if (!id) {
            return jsonResponse({ error: "bad_request", message: "会话 id 不合法" }, 400, cors);
        }
        return await handleChatRemoveMember(request, env, cors, id, decodeURIComponent(match[2]));
    }

    match = path.match(/^\/api\/chat\/conversations\/([^/]+)\/admins\/([^/]+)$/);
    if (match && method === "DELETE") {
        const id = chatConversationId(decodeURIComponent(match[1]));
        if (!id) {
            return jsonResponse({ error: "bad_request", message: "会话 id 不合法" }, 400, cors);
        }
        return await handleChatAdmins(request, env, cors, id, decodeURIComponent(match[2]), true);
    }

    match = path.match(/^\/api\/chat\/conversations\/([^/]+)\/announcement\/pin$/);
    if (match && method === "POST") {
        const id = chatConversationId(decodeURIComponent(match[1]));
        if (!id) {
            return jsonResponse({ error: "bad_request", message: "会话 id 不合法" }, 400, cors);
        }
        return await handleChatAnnouncementPin(request, env, cors, id);
    }

    match = path.match(/^\/api\/chat\/conversations\/([^/]+)$/);
    if (match) {
        const id = chatConversationId(decodeURIComponent(match[1]));
        if (!id) {
            return jsonResponse({ error: "bad_request", message: "会话 id 不合法" }, 400, cors);
        }
        if (method === "GET") {
            return await handleChatConversationDetail(request, env, cors, id);
        }
        if (method === "PATCH") {
            return await handleChatRename(request, env, cors, id);
        }
        if (method === "DELETE") {
            return await handleChatDeleteConversation(request, env, cors, id);
        }
    }

    match = path.match(/^\/api\/chat\/messages\/([^/]+)\/recall$/);
    if (match && method === "POST") {
        return await handleChatRecall(request, env, cors, decodeURIComponent(match[1]));
    }

    match = path.match(/^\/api\/chat\/messages\/([^/]+)\/forward$/);
    if (match && method === "POST") {
        return await handleChatForward(request, env, cors, decodeURIComponent(match[1]));
    }

    match = path.match(/^\/api\/chat\/messages\/([^/]+)$/);
    if (match && method === "DELETE") {
        return await handleChatDeleteMessage(request, env, cors, decodeURIComponent(match[1]), false);
    }

    match = path.match(/^\/api\/chat\/friends\/requests\/([^/]+)\/(accept|decline)$/);
    if (match && method === "POST") {
        return await handleChatFriendDecision(request, env, cors, decodeURIComponent(match[1]), match[2]);
    }

    match = path.match(/^\/api\/chat\/friends\/([^/]+)$/);
    if (match && method === "DELETE") {
        return await handleChatRemoveFriend(request, env, cors, decodeURIComponent(match[1]));
    }

    match = path.match(/^\/api\/chat\/blocks\/([^/]+)$/);
    if (match && method === "DELETE") {
        return await handleChatUnblock(request, env, cors, decodeURIComponent(match[1]));
    }

    match = path.match(/^\/api\/chat\/media\/([^/]+)$/);
    if (match && method === "GET") {
        const id = String(decodeURIComponent(match[1]));
        if (!CHAT_MEDIA_ID_PATTERN.test(id)) {
            return jsonResponse({ error: "bad_request", message: "media id 不合法" }, 400, cors);
        }
        return await handleChatMediaGet(request, env, cors, id);
    }

    match = path.match(/^\/api\/chat\/admin\/conversations\/([^/]+)\/messages$/);
    if (match && method === "GET") {
        const id = chatConversationId(decodeURIComponent(match[1]));
        if (!id) {
            return jsonResponse({ error: "bad_request", message: "会话 id 不合法" }, 400, cors);
        }
        return await handleChatAdminMessages(request, env, cors, id);
    }

    match = path.match(/^\/api\/chat\/admin\/conversations\/([^/]+)$/);
    if (match && method === "DELETE") {
        const id = chatConversationId(decodeURIComponent(match[1]));
        if (!id) {
            return jsonResponse({ error: "bad_request", message: "会话 id 不合法" }, 400, cors);
        }
        return await handleChatAdminDeleteConversation(request, env, cors, id);
    }

    match = path.match(/^\/api\/chat\/admin\/messages\/([^/]+)$/);
    if (match && method === "DELETE") {
        return await handleChatDeleteMessage(request, env, cors, decodeURIComponent(match[1]), true);
    }

    return null;
}

/* ───────────────── ChatHub：WebSocket 实时推送 ───────────────── */

export class ChatHub {
    constructor(state, env) {
        this.state = state;
        this.env = env;
        this.sockets = new Map();
    }

    async fetch(request) {
        const url = new URL(request.url);

        if (url.pathname === "/notify" && request.method === "POST") {
            let payload = {};
            try {
                payload = await request.json();
            } catch (error) {
                payload = {};
            }
            const targets = Array.isArray(payload.targets) ? payload.targets : [];
            const exclude = typeof payload.exclude === "string" ? payload.exclude : "";
            this.publish(targets, payload.event || {}, exclude);
            return jsonResponse({ ok: true, online: Array.from(this.sockets.keys()) }, 200, {});
        }

        if (url.pathname === "/presence" && request.method === "GET") {
            return jsonResponse({ ok: true, online: Array.from(this.sockets.keys()) }, 200, {});
        }

        if (url.pathname === "/ws") {
            const upgrade = String(request.headers.get("Upgrade") || request.headers.get("upgrade") || "").toLowerCase();
            if (upgrade !== "websocket") {
                return jsonResponse({ error: "upgrade_required", message: "需要 WebSocket 升级请求" }, 426, {});
            }

            const login = String(request.headers.get("x-vtx-login") || "").trim();
            if (!login) {
                return jsonResponse({ error: "unauthorized", message: "缺少登录信息" }, 401, {});
            }

            const pair = new WebSocketPair();
            const client = pair[0];
            const server = pair[1];
            server.accept();
            this.attach(login, server);

            server.addEventListener("message", (event) => this.onMessage(login, server, event.data));
            server.addEventListener("close", () => this.detach(login, server));
            server.addEventListener("error", () => this.detach(login, server));

            this.send(server, {
                type: "hello",
                login,
                online: Array.from(this.sockets.keys()),
                at: Date.now()
            });
            this.publish(Array.from(this.sockets.keys()), {
                type: "presence",
                online: Array.from(this.sockets.keys())
            });

            return new Response(null, { status: 101, webSocket: client });
        }

        return jsonResponse({ error: "not_found", message: "未知的 ChatHub 接口" }, 404, {});
    }

    attach(login, socket) {
        let set = this.sockets.get(login);
        if (!set) {
            set = new Set();
            this.sockets.set(login, set);
        }
        set.add(socket);
    }

    detach(login, socket) {
        const set = this.sockets.get(login);
        if (set) {
            set.delete(socket);
            if (!set.size) {
                this.sockets.delete(login);
            }
        }
        this.publish(Array.from(this.sockets.keys()), {
            type: "presence",
            online: Array.from(this.sockets.keys())
        });
    }

    onMessage(login, socket, raw) {
        let data = null;
        try {
            data = JSON.parse(String(raw));
        } catch (error) {
            data = null;
        }
        if (!data || typeof data !== "object") {
            return;
        }
        if (data.type === "ping") {
            this.send(socket, { type: "pong", at: Date.now() });
        }
        if (data.type === "presence") {
            this.send(socket, { type: "presence", online: Array.from(this.sockets.keys()) });
        }
    }

    send(socket, data) {
        try {
            socket.send(JSON.stringify(data));
        } catch (error) {
            /* 忽略已经关闭的连接 */
        }
    }

    publish(targets, event, exclude) {
        if (!event || typeof event !== "object") {
            return;
        }
        const text = JSON.stringify(event);
        const seen = new Set();

        for (const login of targets) {
            if (!login || login === exclude) {
                continue;
            }
            const set = this.sockets.get(login);
            if (!set) {
                continue;
            }
            for (const socket of set) {
                if (seen.has(socket)) {
                    continue;
                }
                seen.add(socket);
                try {
                    socket.send(text);
                } catch (error) {
                    /* 忽略已经关闭的连接 */
                }
            }
        }
    }
}

/* ───────── 1.2.0：账户写锁（Durable Object，跨 isolate 串行化余额修改） ───────── */

export class AccountsLock {
    constructor(state) {
        this.state = state;
        this.holder = "";
        this.expiresAt = 0;
    }

    async fetch(request) {
        const { pathname } = new URL(request.url);
        const now = Date.now();

        if (pathname === "/lock") {
            if (this.holder && now < this.expiresAt) {
                return jsonResponse({ granted: false, retryAfterMs: this.expiresAt - now }, 200);
            }
            this.holder = randomCode(8);
            this.expiresAt = now + ACCOUNTS_LOCK_LEASE_MS;
            return jsonResponse({ granted: true, token: this.holder }, 200);
        }

        if (pathname === "/unlock") {
            this.holder = "";
            this.expiresAt = 0;
            return jsonResponse({ ok: true }, 200);
        }

        return jsonResponse({ error: "not_found" }, 404);
    }
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        const cors = corsHeaders(env, request);
        if (request.method === "OPTIONS") {
            return new Response(null, { status: 204, headers: cors });
        }

        if (!cors["access-control-allow-origin"] && request.headers.get("Origin")) {
            return jsonResponse({ error: "origin_not_allowed", message: "该站点未被允许调用此 API" }, 403, cors);
        }

        try {
            if (url.hostname === "bank-xsmmc.caldson.us.ci") {
                const page = await fetch("https://xsmmc.caldson.us.ci/bank.html", { cf: { cacheTtl: 0 } });
                return new Response(await page.text(), { status: page.status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
            }

            if (url.pathname === "/" || url.pathname === "/api" || url.pathname === "/api/health") {
                return jsonResponse({
                    name: "Vitual XRing API",
                    version: VERSION,
                    ok: true,
                    storage: hasKv(env) ? "workers-kv" : "github",
                    chat: {
                        version: CHAT_VERSION,
                        enabled: chatEnabled(env)
                    },
                    uno: {
                        version: UNO_VERSION,
                        enabled: chatEnabled(env) && hasKv(env)
                    },
                    social: {
                        version: SOCIAL_VERSION,
                        enabled: hasKv(env)
                    },
                    xos: {
                        version: VERSION,
                        editions: 4,
                        virtualDesktop: true
                    },
                    vord: {
                        version: VORD_VERSION,
                        enabled: hasKv(env)
                    },
                    vpan: {
                        version: VPAN_VERSION,
                        enabled: hasKv(env)
                    },
                    vtoy: {
                        version: VTOY_VERSION,
                        enabled: hasKv(env)
                    },
                    vdex: {
                        version: VDEX_VERSION,
                        enabled: hasKv(env)
                    }
                }, 200, cors);
            }

            if (url.pathname === "/api/xos/files") {
                if (request.method === "GET" || request.method === "POST") {
                    return await handleXosFiles(request, env, cors);
                }
            }

            {
                const xosFileMatch = url.pathname.match(/^\/api\/xos\/files\/([^/]+)$/);
                if (xosFileMatch) {
                    return await handleXosFile(request, env, cors, decodeURIComponent(xosFileMatch[1]));
                }
            }

            if (url.pathname === "/api/shop" && request.method === "GET") {
                return await handleShopStock(request, env, cors);
            }

            if (url.pathname === "/api/shop/application") {
                if (request.method === "GET" || request.method === "POST") {
                    return await handleShopApplication(request, env, cors);
                }
            }

            if (url.pathname === "/api/shops" && request.method === "GET") {
                return await handlePublicShops(request, env, cors);
            }

            if (url.pathname === "/api/shop/merchant-products" && request.method === "GET") {
                return await handlePublicMerchantProducts(request, env, cors);
            }

            if (url.pathname === "/api/merchant/products") {
                if (request.method === "GET" || request.method === "POST") {
                    return await handleMerchantProducts(request, env, cors);
                }
            }

            {
                const merchantProductRoute = url.pathname.match(/^\/api\/merchant\/products\/([^/]+)$/);
                if (merchantProductRoute && request.method === "DELETE") {
                    return await handleMerchantProductDelete(request, env, cors, decodeURIComponent(merchantProductRoute[1]));
                }
            }

            if (url.pathname === "/api/login" && request.method === "POST") {
                return await handleLogin(request, env, cors);
            }

            if (url.pathname === "/api/register" && request.method === "POST") {
                return await handleRegister(request, env, cors);
            }

            const apiKeyMatch = url.pathname.match(/^\/api\/me\/apikeys(?:\/([^/]+))?$/);
            if (apiKeyMatch) {
                return await handleApiKeys(request, env, cors, apiKeyMatch[1] || "");
            }

            if (url.pathname === "/api/me/membership") {
            return await handleMembership(request, env, cors);
        }

        if (url.pathname === "/api/me" && request.method === "GET") {
                return await handleMe(request, env, cors);
            }

            const mePath = url.pathname.match(/^\/api\/me\/data(?:\/([^/]+))?(?:\/([^/]+))?$/);
            if (mePath) {
                const game = mePath[1] ? decodeURIComponent(mePath[1]) : "";
                const key = mePath[2] ? decodeURIComponent(mePath[2]) : "";
                const method = request.method;

                if (!game) {
                    return jsonResponse({
                        error: "bad_request",
                        message: "写入数据需要指定游戏名称：PUT /api/me/data/{游戏名称}，body 为该游戏的 JSON 对象"
                    }, 400, cors);
                }

                const session = await requireSession(request, env, cors);
                if (session.error) {
                    return session.error;
                }

                if (method === "PUT" && !key) {
                    return await handleSetData(request, env, cors, session.payload.sub, game);
                }
                if (method === "GET" && !key) {
                    return await handleGetData(request, env, cors, session.payload.sub, game);
                }
                if (method === "DELETE") {
                    return await handleDeleteData(request, env, cors, session.payload.sub, game, key);
                }
            }

            if (url.pathname === "/api/me/trades" && request.method === "POST") {
                return await handleTrade(request, env, cors, null);
            }

            if (url.pathname === "/api/me/receipt-code") {
                if (request.method === "POST") {
                    return await handleCreateReceiptCode(request, env, cors);
                }
                if (request.method === "GET") {
                    return await handleGetReceiptCode(request, env, cors);
                }
                if (request.method === "DELETE") {
                    return await handleDeleteReceiptCode(request, env, cors);
                }
            }

            const receiptRoute = url.pathname.match(/^\/api\/receipt-codes\/([^/]+)(\/pay)?$/);
            if (receiptRoute) {
                const code = decodeURIComponent(receiptRoute[1]);

                if (!RECEIPT_CODE_PATTERN.test(code)) {
                    return jsonResponse({ error: "bad_request", message: "收款码格式不正确" }, 400, cors);
                }

                if (receiptRoute[2] && request.method === "POST") {
                    return await handlePayReceiptCode(request, env, cors, code);
                }
                if (!receiptRoute[2] && request.method === "GET") {
                    return await handleResolveReceiptCode(request, env, cors, code);
                }
            }

            const tradeRoute = url.pathname.match(/^\/api\/accounts\/([^/]+)\/trades$/);
            if (tradeRoute && request.method === "POST") {
                return await handleTrade(request, env, cors, decodeURIComponent(tradeRoute[1]));
            }

            if (url.pathname === "/api/accounts" && request.method === "GET") {
                return await handleAccounts(request, env, cors);
            }

            const accountDataPath = url.pathname.match(/^\/api\/accounts\/([^/]+)\/data(?:\/([^/]+))?(?:\/([^/]+))?$/);
            if (accountDataPath) {
                const login = decodeURIComponent(accountDataPath[1]);
                const game = accountDataPath[2] ? decodeURIComponent(accountDataPath[2]) : "";
                const key = accountDataPath[3] ? decodeURIComponent(accountDataPath[3]) : "";
                const method = request.method;

                if (!game) {
                    return jsonResponse({
                        error: "bad_request",
                        message: `写入数据需要指定游戏名称：PUT /api/accounts/${login}/data/{游戏名称}`
                    }, 400, cors);
                }

                if (method === "PUT" && !key) {
                    return await handleSetData(request, env, cors, login, game);
                }
                if (method === "GET" && !key) {
                    return await handleGetData(request, env, cors, login, game);
                }
                if (method === "DELETE") {
                    return await handleDeleteData(request, env, cors, login, game, key);
                }
            }

            const accountRoute = url.pathname.match(/^\/api\/accounts\/([^/]+)$/);
            if (accountRoute && request.method === "GET") {
                return await handleAccount(request, env, cors, decodeURIComponent(accountRoute[1]));
            }

            if (url.pathname === "/api/me/username" && request.method === "PUT") {
                return await handleUpdateUsername(request, env, cors);
            }

            if (url.pathname === "/api/me/password" && request.method === "PUT") {
                return await handleUpdatePassword(request, env, cors);
            }

            if (url.pathname === "/api/me/bgm/start" && request.method === "POST") {
                return await handleBgmStart(request, env, cors);
            }

            if (url.pathname === "/api/me/bgm/reward" && request.method === "POST") {
                return await handleBgmReward(request, env, cors);
            }

            if (url.pathname === "/api/me/checkin" && request.method === "POST") {
                return await handleCheckin(request, env, cors);
            }

            if (url.pathname === "/api/me/transfer" && request.method === "POST") {
                return await handleTransfer(request, env, cors);
            }

            if (url.pathname === "/api/me/withdraw" && request.method === "POST") {
                return await handleWithdraw(request, env, cors);
            }

            if (url.pathname === "/api/me/billing" && request.method === "POST") {
                return await handleBilling(request, env, cors);
            }

            if (url.pathname === "/api/me/purchase" && request.method === "POST") {
                return await handlePurchase(request, env, cors);
            }

            if (url.pathname === "/api/me/login-location" && request.method === "POST") {
                return await handleLoginLocation(request, env, cors);
            }

            if (url.pathname === "/api/me/redeem" && request.method === "POST") {
                return await handleGiftRedeem(request, env, cors);
            }

            if (url.pathname === "/api/admin/accounts") {
                if (request.method === "GET") {
                    return await handleAdminList(request, env, cors);
                }
                if (request.method === "POST") {
                    return await handleAdminCreate(request, env, cors);
                }
            }

            if (url.pathname === "/api/admin/log" && request.method === "GET") {
                return await handleAdminLog(request, env, cors);
            }

            if (url.pathname === "/api/admin/shop-applications" && request.method === "GET") {
                return await handleAdminShopApplications(request, env, cors);
            }

            if (url.pathname === "/api/admin/merchant-products" && request.method === "GET") {
                return await handleAdminMerchantProducts(request, env, cors);
            }

            {
                const adminMerchantRoute = url.pathname.match(/^\/api\/admin\/merchant-products\/([^/]+)$/);
                if (adminMerchantRoute && (request.method === "POST" || request.method === "PUT")) {
                    return await handleAdminMerchantReview(request, env, cors, decodeURIComponent(adminMerchantRoute[1]));
                }
            }

            {
                const adminShopRoute = url.pathname.match(/^\/api\/admin\/shop-applications\/([^/]+)$/);
                if (adminShopRoute) {
                    if (request.method === "POST" || request.method === "PUT") {
                        return await handleAdminShopReview(request, env, cors, decodeURIComponent(adminShopRoute[1]));
                    }
                }
            }

            if (url.pathname === "/api/admin/gifts") {
                if (request.method === "GET") {
                    return await handleAdminGiftList(request, env, cors);
                }
                if (request.method === "POST") {
                    return await handleAdminGiftCreate(request, env, cors);
                }
            }

            const adminGiftRoute = url.pathname.match(/^\/api\/admin\/gifts\/([^/]+)$/);
            if (adminGiftRoute) {
                const code = decodeURIComponent(adminGiftRoute[1]);
                if (request.method === "PUT") {
                    return await handleAdminGiftUpdate(request, env, cors, code);
                }
                if (request.method === "DELETE") {
                    return await handleAdminGiftDelete(request, env, cors, code);
                }
            }

            const adminTradeRoute = url.pathname.match(/^\/api\/admin\/accounts\/([^/]+)\/trades$/);
            if (adminTradeRoute && request.method === "POST") {
                return await handleAdminTrade(request, env, cors, decodeURIComponent(adminTradeRoute[1]));
            }

            const adminAccountRoute = url.pathname.match(/^\/api\/admin\/accounts\/([^/]+)$/);
            if (adminAccountRoute) {
                const login = decodeURIComponent(adminAccountRoute[1]);

                if (request.method === "PUT") {
                    return await handleAdminUpdate(request, env, cors, login);
                }
                if (request.method === "DELETE") {
                    return await handleAdminDelete(request, env, cors, login);
                }
            }

            if (url.pathname.startsWith("/vtoy-app/")) {
                return await serveVtoyPage(request, env, url);
            }
            if (url.pathname.startsWith("/vdex-site/")) {
                return await serveVdexPage(request, env, url);
            }

            if (url.pathname === "/api/bank" || url.pathname.startsWith("/api/bank/")) {
                return await routeBank(request, env, cors, { jsonResponse, readJsonBody, plainObject, requireSession, commitAccounts, addMoney, checkPassword, HttpError });
            }

            if (url.pathname === "/api/vdex" || url.pathname.startsWith("/api/vdex/")) {
                return await routeVdex(request, env, cors, {
                    jsonResponse,
                    readJsonBody,
                    plainObject,
                    requireSession,
                    commitAccounts,
                    addMoney,
                    moneyCents: moneyCentsExact,
                    pushTrade,
                    shanghaiTimestamp,
                    HttpError,
                    checkPassword
                });
            }

            if (url.pathname === "/api/vtoy" || url.pathname.startsWith("/api/vtoy/")) {
                return await routeVtoy(request, env, cors, {
                    jsonResponse,
                    readJsonBody,
                    plainObject,
                    requireSession,
                    requireAdmin,
                    checkPassword
                });
            }

            if (url.pathname === "/api/vpan" || url.pathname.startsWith("/api/vpan/")) {
                return await routeVpan(request, env, cors, {
                    jsonResponse,
                    readJsonBody,
                    plainObject,
                    requireSession,
                    loadAccounts,
                    commitAccounts,
                    checkPassword,
                    pushTrade,
                    HttpError,
                    fromCents,
                    shanghaiTimestamp,
                    withStoreLock
                });
            }

            if (url.pathname === "/api/vord" || url.pathname.startsWith("/api/vord/")) {
                return await routeVord(request, env, cors, {
                    jsonResponse,
                    readJsonBody,
                    plainObject,
                    requireSession,
                    optionalLogin: (req) => optionalLogin(req, env),
                    loadAccounts,
                    withStoreLock
                });
            }

            if (url.pathname === "/api/social" || url.pathname.startsWith("/api/social/")) {
                return await routeSocial(request, env, cors, {
                    jsonResponse,
                    readJsonBody,
                    plainObject,
                    requireSession,
                    optionalLogin: (req) => optionalLogin(req, env),
                    isPlatformAdmin,
                    checkPassword,
                    commitAccounts,
                    loadAccounts,
                    displayName: async (login) => {
                        const accounts = await loadAccounts(env);
                        return chatDisplayName(accounts, login);
                    },
                    shanghaiTimestamp,
                    clientIp
                });
            }

            if (url.pathname.startsWith("/api/videos")) {
                return await routeVideos(request, env, cors);
            }

            if (url.pathname.startsWith("/api/uno/")) {
                const unoResponse = await uno.routeUno(request, env, cors);
                if (unoResponse) {
                    return unoResponse;
                }
            }

            if (url.pathname.startsWith("/api/chat/")) {
                const chatResponse = await routeChat(request, env, cors);
                if (chatResponse) {
                    return chatResponse;
                }
            }

            return jsonResponse({ error: "not_found", message: "接口不存在" }, 404, cors);
        } catch (error) {
            if (error instanceof HttpError) {
                return jsonResponse({ error: error.code, message: error.message }, error.status, cors);
            }
            // 1.2.0：不再把内部异常信息（KV/上游细节）回给客户端
            console.error("vtx-api unhandled error", error && error.stack ? error.stack : error);
            return jsonResponse({
                error: "upstream_error",
                message: "服务端内部错误，请稍后重试"
            }, 502, cors);
        }
    }
};

/* 3.1.0：AUDIV 会议 WebSocket 中转（Durable Object） */
export { MeetingHub };
