/**
 * 黄果短剧 · HGhub 数据源插件（HPP 1）
 *
 * 上游：https://huangguoai.com
 * 已核实的接口（2026-11-29 实测）：
 *   GET  /api/home                                   首页聚合（banners/featured/latest/cate_rec/topic_rec）
 *   GET  /api/home/latest?page=&size=                最新上架
 *   GET  /api/site/categories/video                  视频分类（id/name/route）
 *   GET  /api/videos/category/{route}?page=&size=&sort=   分类列表（sort: new | hot）
 *   GET  /api/ranks/hot                              热播榜
 *   GET  /api/search?q=&page=&size=                  搜索
 *   GET  /api/search/suggest?q=                      搜索联想
 *   GET  /api/search/hot                             热搜词
 *   GET  /api/feed/recommend?page=&size=             沉浸式信息流
 *   GET  /api/videos/{id}                            详情（含 episodes/ep_num/status/duration）
 *   GET  /api/videos/{id}/comments?page=&size=&ep=   评论
 *   POST /api/videos/{id}/episodes/{ep}/playback     播放（必须带 Content-Type: application/json 与空 JSON 体）
 *
 * 说明：
 * - 播放流为 HLS（AES-128），清单与分片地址自带签名，无需额外请求头；清单与分片均以 GET 直接可取。
 * - 不缓存播放结果：宿主以 reason: "refresh" 重新调用时总是向上游重新取流。
 *   清单 auth_key 首段实测随请求时间递增（不是失效时间），因此不声明 expiresAt。
 * - 视频 id 与分集 ep_num 一律保留上游原值，不做重排。
 */

export const meta = {
  id: "huangguo-drama",
  name: "黄果短剧",
  version: "1.0.0",
  protocol: 1,
  description: "黄果短剧（huangguoai.com）点播源：首页推荐、分类榜单、搜索与分集 HLS 播放。",
  author: "cuebo",
  kind: "source",
  mature: true,
  linkDomains: ["huangguoai.com", "www.huangguoai.com"],
  defaultHeaders: { Referer: "https://huangguoai.com/" },
  timeouts: { read: 20, playback: 30 },
};

export default function createPlugin(hg) {
  const BASE = "https://huangguoai.com";
  const ORIGIN = "https://huangguoai.com";
  const DEFAULT_PAGE_SIZE = 20;

  /* ---------------------------------------------------------------- 基础工具 */

  function absUrl(value) {
    if (value === null || value === undefined) return undefined;
    const s = String(value).trim();
    if (!s) return undefined;
    if (/^https?:\/\//i.test(s)) return s;
    if (s.indexOf("//") === 0) return "https:" + s;
    if (s.charAt(0) === "/") return ORIGIN + s;
    return undefined;
  }

  function toNumber(value) {
    if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
    if (typeof value === "string") {
      const n = Number(value.trim());
      return Number.isFinite(n) ? n : undefined;
    }
    return undefined;
  }

  function toCount(value) {
    const n = toNumber(value);
    if (n === undefined || n < 0) return undefined;
    return Math.round(n);
  }

  function toSec(value) {
    const n = toNumber(value);
    if (n === undefined || n <= 0) return undefined;
    return Math.round(n);
  }

  /** 上游时间形如 "2026-10-27 21:31:58"，按站点时区 UTC+8 解释，返回 Unix 毫秒。 */
  function toMillis(value) {
    if (value === null || value === undefined) return undefined;
    const text = String(value).trim();
    const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(text);
    if (!m) return undefined;
    const ms = Date.UTC(
      Number(m[1]),
      Number(m[2]) - 1,
      Number(m[3]),
      Number(m[4]) - 8,
      Number(m[5]),
      Number(m[6])
    );
    return Number.isFinite(ms) && ms > 0 ? ms : undefined;
  }

  function cleanText(value, maxLen) {
    if (typeof value !== "string") return undefined;
    const s = value.replace(/\s+/g, " ").trim();
    if (!s) return undefined;
    return maxLen && s.length > maxLen ? s.slice(0, maxLen) : s;
  }

  function clampSize(limit) {
    const n = toNumber(limit);
    if (n === undefined) return DEFAULT_PAGE_SIZE;
    return Math.min(100, Math.max(1, Math.round(n)));
  }

  function decodePage(cursor) {
    if (cursor === null || cursor === undefined || cursor === "") return 1;
    const n = Number(String(cursor).trim());
    if (!Number.isFinite(n) || n < 1) {
      throw new hg.PluginError("INVALID_ARGUMENT", "分页游标无效");
    }
    return Math.floor(n);
  }

  function nextCursor(pagination) {
    if (!pagination || typeof pagination !== "object") return null;
    const page = toNumber(pagination.page);
    const pages = toNumber(pagination.pages);
    if (page === undefined || pages === undefined) return null;
    return page < pages ? String(page + 1) : null;
  }

  /* ---------------------------------------------------------------- 网络与错误 */

  function fail(res, payload) {
    const status = res && typeof res.status === "number" ? res.status : 0;
    const msg = payload && typeof payload === "object" && typeof payload.msg === "string" ? payload.msg.trim() : "";

    if (status === 429) {
      const retry = toNumber(res.headers && res.headers["retry-after"]);
      return new hg.PluginError("RATE_LIMITED", "请求过于频繁，请稍后再试", {
        retryAfterSec: retry !== undefined && retry > 0 ? retry : 30
      });
    }
    if (status === 401 || status === 403) {
      return new hg.PluginError("CONTENT_LOCKED", msg || "该内容当前不可访问");
    }
    if (status === 404) {
      return new hg.PluginError("NOT_FOUND", msg || "内容不存在");
    }
    if (status === 410) {
      return new hg.PluginError("CONTENT_LOCKED", msg || "内容已下线");
    }
    if (status >= 500) {
      return new hg.PluginError("UPSTREAM_ERROR", msg || "来源暂时不可用");
    }
    if (msg) {
      if (msg.indexOf("不存在") >= 0) return new hg.PluginError("NOT_FOUND", msg);
      if (msg.indexOf("下线") >= 0) return new hg.PluginError("CONTENT_LOCKED", msg);
      if (msg.indexOf("频繁") >= 0) {
        return new hg.PluginError("RATE_LIMITED", msg, { retryAfterSec: 30 });
      }
      return new hg.PluginError("UPSTREAM_ERROR", msg);
    }
    return new hg.PluginError("UPSTREAM_ERROR", "来源返回了无法识别的响应");
  }

  /** 统一 GET/POST JSON 请求，返回 payload.data。 */
  async function request(ctx, path, options) {
    const opts = options || {};
    const init = {
      url: BASE + path,
      method: opts.method || "GET",
      responseType: "json",
      timeoutMs: 15000,
      maxBytes: 4 * 1024 * 1024,
      signal: ctx && ctx.signal
    };
    if (opts.query) init.query = opts.query;
    if (opts.json !== undefined) init.body = { json: opts.json };
    if (init.method === "GET") init.retry = 1;

    const res = await hg.http.fetch(init);

    let payload;
    try {
      payload = res.data;
    } catch (err) {
      throw new hg.PluginError("UPSTREAM_CHANGED", "来源响应格式已变化");
    }
    if (!res.ok) throw fail(res, payload);
    if (!payload || typeof payload !== "object") {
      throw new hg.PluginError("UPSTREAM_CHANGED", "来源响应格式已变化");
    }
    if (payload.status !== undefined && Number(payload.status) !== 1) {
      throw fail(res, payload);
    }
    const data = payload.data;
    if (data === undefined || data === null) {
      throw new hg.PluginError("UPSTREAM_CHANGED", "来源响应缺少数据");
    }
    if (typeof data === "string") {
      throw fail(res, { msg: data });
    }
    return data;
  }

  function ensureItems(data, where) {
    if (!data || typeof data !== "object" || !Array.isArray(data.items)) {
      throw new hg.PluginError("UPSTREAM_CHANGED", "来源数据结构已变化（" + where + "）");
    }
    return data.items;
  }

  /* ---------------------------------------------------------------- 数据映射 */

  const TYPE_SHORT = "short";

  function authorOf(raw) {
    if (!raw || typeof raw !== "object") return undefined;
    const name = cleanText(raw.name, 200);
    if (!name) return undefined;
    const out = { id: raw.id === undefined || raw.id === null ? name : String(raw.id), name: name };
    const avatar = absUrl(raw.avatar);
    if (avatar) out.avatar = avatar;
    const followers = toCount(raw.followers);
    if (followers !== undefined) out.followers = followers;
    return out;
  }

  function statsOf(raw) {
    const stats = {};
    const hot = toCount(raw.hot);
    if (hot !== undefined) stats.hot = hot;
    const likes = toCount(raw.like_count !== undefined ? raw.like_count : raw.likes);
    if (likes !== undefined) stats.likes = likes;
    const favorites = toCount(raw.collect_count !== undefined ? raw.collect_count : raw.collectsNum);
    if (favorites !== undefined) stats.favorites = favorites;
    const comments = toCount(raw.comment_count !== undefined ? raw.comment_count : raw.commentsCount);
    if (comments !== undefined) stats.comments = comments;
    return Object.keys(stats).length ? stats : undefined;
  }

  function tagsOf(raw) {
    const list = Array.isArray(raw.tags) ? raw.tags : [];
    const out = [];
    for (let i = 0; i < list.length && out.length < 20; i += 1) {
      const tag = cleanText(list[i], 30);
      if (tag && out.indexOf(tag) < 0) out.push(tag);
    }
    return out.length ? out : undefined;
  }

  /** 列表/搜索/信息流条目 → MediaItem */
  function toItem(raw) {
    if (!raw || typeof raw !== "object") return null;
    if (raw.id === undefined || raw.id === null || raw.id === "") return null;
    const title = cleanText(raw.title, 200) || cleanText(raw.desc, 200);
    if (!title) return null;

    const item = { id: String(raw.id), title: title, type: TYPE_SHORT };

    const cover = absUrl(raw.cover);
    if (cover) item.cover = cover;
    const backdrop = absUrl(raw.cover_h) || absUrl(raw.backdrop) || absUrl(raw.poster);
    if (backdrop) item.backdrop = backdrop;

    const description = cleanText(raw.desc !== undefined ? raw.desc : raw.description, 5000);
    if (description) item.description = description;

    const tags = tagsOf(raw);
    if (tags) item.tags = tags;

    const score = toNumber(raw.score);
    if (score !== undefined && score >= 0 && score <= 10) item.score = score;

    const episodeCount = toCount(raw.episode_count !== undefined ? raw.episode_count : raw.episodeCount);
    if (episodeCount !== undefined) item.episodeCount = episodeCount;
    const totalEpisodes = toCount(raw.total_episodes !== undefined ? raw.total_episodes : raw.totalEpisodes);
    if (totalEpisodes !== undefined && totalEpisodes > 0) item.totalEpisodes = totalEpisodes;

    const durationSec = toSec(raw.duration);
    if (durationSec !== undefined) item.durationSec = durationSec;

    const stats = statsOf(raw);
    if (stats) item.stats = stats;

    const author = authorOf(raw.author);
    if (author) item.author = author;

    const publishedAt = toMillis(raw.created_at !== undefined ? raw.created_at : raw.play_at);
    if (publishedAt !== undefined) item.publishedAt = publishedAt;

    if (raw.is_finished === true) item.status = "finished";
    else if (raw.is_finished === false) item.status = "ongoing";

    if (raw.is_original === 1 || raw.is_original === true) item.badge = "原创";

    return item;
  }

  function toItems(list) {
    const out = [];
    for (let i = 0; i < list.length; i += 1) {
      const item = toItem(list[i]);
      if (item) out.push(item);
    }
    return out;
  }

  function episodesOf(detail) {
    const raw = Array.isArray(detail.episodes) ? detail.episodes : [];
    const rows = [];
    for (let i = 0; i < raw.length; i += 1) {
      const ep = raw[i];
      if (!ep || typeof ep !== "object") continue;
      const num = toNumber(ep.ep_num !== undefined ? ep.ep_num : ep.episode_number);
      if (num === undefined || num < 0) continue;
      rows.push({ num: num, raw: ep });
    }
    rows.sort(function (a, b) {
      return a.num - b.num;
    });

    const episodes = [];
    for (let i = 0; i < rows.length && i < 5000; i += 1) {
      const num = rows[i].num;
      const ep = rows[i].raw;
      const label = "第" + num + "集";
      const epTitle = cleanText(ep.title, 200);
      const episode = {
        id: String(num),
        index: i + 1,
        episodeNumber: num,
        label: label
      };
      if (epTitle && epTitle !== label && epTitle !== "第" + num + "话") episode.title = epTitle;
      const durationSec = toSec(ep.duration);
      if (durationSec !== undefined) episode.durationSec = durationSec;
      const airDate = toMillis(ep.published_at !== undefined ? ep.published_at : ep.time);
      if (airDate !== undefined) episode.airDate = airDate;
      const status = toNumber(ep.status);
      if (status !== undefined && status !== 1) {
        episode.locked = true;
        episode.lockReason = "该集暂不可播放";
      }
      episodes.push(episode);
    }
    return episodes;
  }

  function normalizeEpisodeId(value) {
    if (value === null || value === undefined || value === "") return 0;
    const text = String(value).trim();
    const m = /(\d+)\s*$/.exec(text);
    if (!m) {
      throw new hg.PluginError("INVALID_ARGUMENT", "分集标识无效");
    }
    return Number(m[1]);
  }

  function normalizeMediaId(value) {
    const text = value === null || value === undefined ? "" : String(value).trim();
    if (!/^\d+$/.test(text)) {
      throw new hg.PluginError("INVALID_ARGUMENT", "作品标识无效");
    }
    return text;
  }

  /* ---------------------------------------------------------------- 上游调用 */

  let categoryCache = null; // 仅当缓存使用，丢失后可重建

  async function loadCategories(ctx) {
    if (categoryCache && categoryCache.length) return categoryCache;
    const data = await request(ctx, "/api/site/categories/video");
    const rows = Array.isArray(data.items) ? data.items : [];
    const list = [];
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (!row || row.id === undefined) continue;
      const label = cleanText(row.name, 200);
      const route = cleanText(row.route, 100);
      if (!label || !route) continue;
      list.push({ id: String(row.id), label: label, route: route, index: toNumber(row.index) });
    }
    if (!list.length) {
      throw new hg.PluginError("UPSTREAM_CHANGED", "来源分类结构已变化");
    }
    list.sort(function (a, b) {
      const ai = a.index === undefined ? 0 : a.index;
      const bi = b.index === undefined ? 0 : b.index;
      if (ai !== bi) return ai - bi;
      return Number(a.id) - Number(b.id);
    });
    categoryCache = list;
    return list;
  }

  /** 分类页可能返回 410（内容已下线）或“分类不存在”，此时不展示该分类。 */
  async function probeCategory(ctx, route) {
    try {
      await request(ctx, "/api/videos/category/" + encodeURIComponent(route), {
        query: { page: 1, size: 1 }
      });
      return true;
    } catch (err) {
      const code = err && err.code;
      if (code === "CONTENT_LOCKED" || code === "NOT_FOUND") return false;
      return true;
    }
  }

  async function visibleCategories(ctx) {
    const list = await loadCategories(ctx);
    if (!list.length || list.length > 12) return list;
    const flags = await Promise.all(
      list.map(function (c) {
        return probeCategory(ctx, c.route);
      })
    );
    const kept = list.filter(function (c, i) {
      return flags[i] !== false;
    });
    return kept.length ? kept : list;
  }

  async function listCategory(ctx, route, sort, page, size) {
    const query = { page: page, size: size };
    if (sort && sort !== "new") query.sort = sort;
    const data = await request(ctx, "/api/videos/category/" + encodeURIComponent(route), { query: query });
    const items = toItems(ensureItems(data, "分类列表"));
    return { items: items, next: nextCursor(data.pagination), total: toCount(data.pagination && data.pagination.total) };
  }

  async function listLatest(ctx, page, size) {
    const data = await request(ctx, "/api/home/latest", { query: { page: page, size: size } });
    const raw = ensureItems(data, "最新上架");
    const items = toItems(raw);
    // 上游返回无 pagination，每页固定 20 条；满页视为仍有下一页，空页即结束。
    const next = raw.length >= 20 ? String(page + 1) : null;
    return { items: items, next: next };
  }

  async function listRankHot(ctx) {
    const data = await request(ctx, "/api/ranks/hot");
    const rows = ensureItems(data, "热播榜");
    const items = [];
    for (let i = 0; i < rows.length && items.length < 100; i += 1) {
      const row = rows[i];
      if (!row || typeof row !== "object") continue;
      const mapped = toItem({
        id: row.video_id !== undefined ? row.video_id : row.id,
        title: row.title,
        cover: row.cover,
        score: row.score,
        tags: row.tags,
        episode_count: row.episode_count,
        is_finished: row.is_finished === true,
        hot: row.metric_value
      });
      if (mapped) items.push(mapped);
    }
    if (!items.length) throw new hg.PluginError("UPSTREAM_CHANGED", "热播榜结构已变化");
    return { items: items, next: null };
  }

  async function searchPage(ctx, query, page, size) {
    const keyword = typeof query === "string" ? query.trim() : "";
    if (!keyword) return { items: [], next: null };
    const data = await request(ctx, "/api/search", {
      query: { q: keyword, page: page, size: size }
    });
    const items = toItems(ensureItems(data, "搜索"));
    return { items: items, next: nextCursor(data.pagination), total: toCount(data.pagination && data.pagination.total) };
  }

  /* ---------------------------------------------------------------- 能力实现 */

  const media = {
    async getDetail(params, ctx) {
      const id = normalizeMediaId(params && params.id);
      const data = await request(ctx, "/api/videos/" + id);
      if (!data || typeof data !== "object") {
        throw new hg.PluginError("UPSTREAM_CHANGED", "作品详情结构已变化");
      }
      const base = toItem({
        id: data.id !== undefined ? data.id : id,
        title: data.title,
        cover: data.cover,
        backdrop: data.preview_url,
        desc: data.description,
        tags: data.tags,
        score: data.score,
        episode_count: data.episode_count,
        total_episodes: data.total_episodes,
        duration: data.duration,
        counts: data.counts,
        hot: data.counts && data.counts.hot,
        like_count: data.counts && data.counts.like,
        collect_count: data.counts && data.counts.collect,
        comment_count: data.counts && data.counts.comment,
        author: data.author,
        created_at: data.created_at,
        is_finished: data.is_finished === true || data.is_finished === 1,
        is_original: data.is_original
      });
      if (!base) throw new hg.PluginError("UPSTREAM_CHANGED", "作品详情缺少必要字段");

      const episodes = episodesOf(data);
      if (!episodes.length) {
        const direct = absUrl(data.video_url);
        const directHevc = absUrl(data.video_url_hevc);
        if (!direct && !directHevc) {
          throw new hg.PluginError("CONTENT_LOCKED", "该作品暂无可用分集");
        }
        episodes.push({ id: "0", index: 1, episodeNumber: 0, label: "正片" });
      }

      const detail = base;
      detail.playlists = [{ id: "main", label: "默认", kind: "main", episodes: episodes }];
      return detail;
    },

    async resolvePlayback(params, ctx) {
      const mediaId = normalizeMediaId(params && params.mediaId);
      const serverId = params && params.serverId;
      if (serverId && serverId !== "main") {
        throw new hg.PluginError("UNSUPPORTED", "该播放线路不可用");
      }
      const ep = normalizeEpisodeId(params && params.episodeId);

      const data = await request(ctx, "/api/videos/" + mediaId + "/episodes/" + ep + "/playback", {
        method: "POST",
        json: {}
      });
      const streamsRaw = data && data.streams;
      if (!streamsRaw || typeof streamsRaw !== "object") {
        throw new hg.PluginError("UPSTREAM_CHANGED", "播放信息结构已变化");
      }

      const mainUrl = absUrl(streamsRaw.main);
      const hevcUrl = absUrl(streamsRaw.hevc);
      if (!mainUrl && !hevcUrl) {
        throw new hg.PluginError("CONTENT_LOCKED", "该集暂无可用播放地址");
      }

      const codecs = Array.isArray(params && params.codecs) ? params.codecs : [];
      const preferHevc = codecs.indexOf("hevc") >= 0 && !!hevcUrl;

      const streams = [];
      function pushStream(url, codec, label) {
        streams.push({
          url: url,
          kind: "media",
          format: "hls",
          codec: codec,
          label: label
        });
      }
      if (preferHevc) pushStream(hevcUrl, "hevc", "HLS HEVC");
      if (mainUrl) pushStream(mainUrl, "h264", "HLS");
      if (hevcUrl && !preferHevc) pushStream(hevcUrl, "hevc", "HLS HEVC");

      return { streams: streams };
    },

    async matchUrl(params, ctx) {
      const raw = params && params.url;
      if (!raw) return null;
      let parsed;
      try {
        parsed = new URL(String(raw));
      } catch (err) {
        return null;
      }
      const host = parsed.hostname.toLowerCase();
      if (host !== "huangguoai.com" && host !== "www.huangguoai.com") return null;
      const m = /^\/video\/(\d+)(?:\/ep-(\d+))?/.exec(parsed.pathname);
      if (!m) return null;
      const result = { mediaId: m[1] };
      if (m[2]) result.episodeId = String(Number(m[2]));
      return result;
    }
  };

  const home = {
    async getSections(params, ctx) {
      const results = await Promise.all([
        request(ctx, "/api/home"),
        listRankHot(ctx).catch(function () {
          return null;
        })
      ]);
      const data = results[0];
      const rank = results[1];
      if (!data || typeof data !== "object") {
        throw new hg.PluginError("UPSTREAM_CHANGED", "首页结构已变化");
      }

      const sections = [];

      const banners = Array.isArray(data.banners) ? data.banners : [];
      if (banners.length) {
        const items = [];
        for (let i = 0; i < banners.length && items.length < 100; i += 1) {
          const row = banners[i];
          if (!row || row.video_id === undefined) continue;
          const desc = cleanText(row.desc, 5000);
          const title = cleanText(row.title, 200) || (desc ? desc.slice(0, 24) : "第" + (i + 1) + "部推荐");
          const item = { id: String(row.video_id), title: title, type: TYPE_SHORT };
          const backdrop = absUrl(row.image);
          if (backdrop) item.backdrop = backdrop;
          if (desc) item.description = desc;
          const score = toNumber(row.score);
          if (score !== undefined && score >= 0 && score <= 10) item.score = score;
          items.push(item);
        }
        if (items.length) {
          sections.push({ id: "banner", title: "今日推荐", layout: "banner", imageAspect: "landscape", items: items });
        }
      }

      function pushList(id, title, layout, rows, more) {
        const items = toItems(rows);
        if (!items.length) return;
        const section = { id: id, title: title, layout: layout, items: items };
        if (more) section.more = true;
        sections.push(section);
      }

      pushList("featured", "精选推荐", "row", Array.isArray(data.featured) ? data.featured : []);
      pushList("latest", "最新上架", "row", Array.isArray(data.latest) ? data.latest : [], true);

      const cateRec = Array.isArray(data.cate_rec) ? data.cate_rec : [];
      for (let i = 0; i < cateRec.length && sections.length < 12; i += 1) {
        const row = cateRec[i];
        if (!row || !Array.isArray(row.videos)) continue;
        const cateId = row.cate_id !== undefined ? row.cate_id : row.cateId;
        const label = cleanText(row.cate_name, 200) || "分类推荐";
        pushList("cate:" + cateId, label + " · 推荐", "grid", row.videos, cateId !== undefined);
      }

      if (rank && rank.items.length) {
        sections.push({ id: "rank:hot", title: "热播榜", layout: "row", items: rank.items, more: true });
      }

      if (!sections.length) {
        throw new hg.PluginError("UPSTREAM_CHANGED", "首页没有可用分区");
      }
      return { items: sections, next: null };
    },

    async listSection(params, ctx) {
      const sectionId = params && params.sectionId ? String(params.sectionId) : "";
      const page = decodePage(params && params.cursor);
      const size = clampSize(params && params.limit);
      if (sectionId === "latest") {
        return listLatest(ctx, page, size);
      }
      if (sectionId === "rank:hot") {
        return listRankHot(ctx);
      }
      if (sectionId.indexOf("cate:") === 0) {
        const cateId = sectionId.slice(5);
        const categories = await loadCategories(ctx);
        let route = null;
        for (let i = 0; i < categories.length; i += 1) {
          if (categories[i].id === cateId) {
            route = categories[i].route;
            break;
          }
        }
        if (!route) throw new hg.PluginError("NOT_FOUND", "分类不存在");
        return listCategory(ctx, route, "new", page, size);
      }
      throw new hg.PluginError("NOT_FOUND", "分区不存在");
    }
  };

  const catalog = {
    async getCategories(params, ctx) {
      const categories = await visibleCategories(ctx);
      const sorts = [
        { id: "new", label: "最新" },
        { id: "hot", label: "最热" }
      ];
      const out = categories.map(function (c) {
        return {
          id: "cate:" + c.id,
          label: c.label,
          sorts: sorts.map(function (s) {
            return { id: s.id, label: s.label };
          })
        };
      });
      out.push({ id: "rank:hot", label: "热播榜" });
      return out;
    },

    async list(params, ctx) {
      const categoryId = params && params.categoryId ? String(params.categoryId) : "";
      const page = decodePage(params && params.cursor);
      const size = clampSize(params && params.limit);
      const sort = params && typeof params.sort === "string" && params.sort ? params.sort : "new";

      if (categoryId === "rank:hot") {
        return listRankHot(ctx);
      }
      if (categoryId.indexOf("cate:") === 0) {
        const cateId = categoryId.slice(5);
        const categories = await loadCategories(ctx);
        let route = null;
        for (let i = 0; i < categories.length; i += 1) {
          if (categories[i].id === cateId) {
            route = categories[i].route;
            break;
          }
        }
        if (!route) throw new hg.PluginError("NOT_FOUND", "分类不存在");
        if (sort !== "new" && sort !== "hot") {
          throw new hg.PluginError("UNSUPPORTED", "不支持该排序方式");
        }
        return listCategory(ctx, route, sort, page, size);
      }
      throw new hg.PluginError("NOT_FOUND", "分类不存在");
    }
  };

  const search = {
    async search(params, ctx) {
      const page = decodePage(params && params.cursor);
      const size = clampSize(params && params.limit);
      return searchPage(ctx, params && params.query, page, size);
    },

    async suggest(params, ctx) {
      const query = params && typeof params.query === "string" ? params.query.trim() : "";
      if (!query) return [];
      const data = await request(ctx, "/api/search/suggest", { query: { q: query } });
      const out = [];
      function push(word) {
        const w = cleanText(word, 60);
        if (w && out.indexOf(w) < 0 && out.length < 10) out.push(w);
      }
      if (Array.isArray(data.items)) data.items.forEach(push);
      if (Array.isArray(data.phrases)) data.phrases.forEach(push);
      return out;
    },

    async trending(params, ctx) {
      const data = await request(ctx, "/api/search/hot");
      const rows = Array.isArray(data.items) ? data.items : [];
      const out = [];
      for (let i = 0; i < rows.length && out.length < 20; i += 1) {
        const row = rows[i];
        const word = row && typeof row === "object" ? cleanText(row.word, 60) : cleanText(row, 60);
        if (word && out.indexOf(word) < 0) out.push(word);
      }
      return out;
    }
  };

  const feed = {
    async list(params, ctx) {
      const page = decodePage(params && params.cursor);
      const size = clampSize(params && params.limit);
      const data = await request(ctx, "/api/feed/recommend", { query: { page: page, size: size } });
      const items = toItems(ensureItems(data, "信息流"));
      for (let i = 0; i < items.length; i += 1) {
        items[i].entryEpisodeId = "1";
      }
      return { items: items, next: nextCursor(data.pagination) };
    }
  };

  const comments = {
    async list(params, ctx) {
      const target = params && params.target;
      if (!target || target.kind !== "media") {
        throw new hg.PluginError("UNSUPPORTED", "该来源只支持作品评论");
      }
      const mediaId = normalizeMediaId(target.mediaId);
      const page = decodePage(params && params.cursor);
      const size = clampSize(params && params.limit);
      const query = { page: page, size: size };
      if (target.episodeId !== undefined && target.episodeId !== null && target.episodeId !== "") {
        query.ep = normalizeEpisodeId(target.episodeId);
      }

      const data = await request(ctx, "/api/videos/" + mediaId + "/comments", { query: query });
      const rows = ensureItems(data, "评论");
      const out = [];
      for (let i = 0; i < rows.length && out.length < 100; i += 1) {
        const row = rows[i];
        if (!row || typeof row !== "object") continue;
        const text = cleanText(row.content !== undefined ? row.content : row.text, 5000);
        if (!text) continue;
        const comment = {
          id: String(row.id),
          author: {
            name: cleanText(row.nickname, 200) || "匿名用户"
          },
          text: text
        };
        const userId = row.user_id !== undefined ? row.user_id : row.userId;
        if (userId !== undefined && userId !== null) comment.author.id = String(userId);
        const avatar = absUrl(row.avatar);
        if (avatar) comment.author.avatar = avatar;
        const createdAt = toMillis(row.created_at);
        if (createdAt !== undefined) comment.createdAt = createdAt;
        const likes = toCount(row.like_count);
        if (likes !== undefined) comment.likes = likes;
        if (row.liked === true) comment.liked = true;
        if (row.is_pinned === true) comment.pinned = true;
        const replyCount = toCount(row.reply_count);
        if (replyCount !== undefined) comment.replyCount = replyCount;
        const region = cleanText(row.ip_region, 40);
        if (region) comment.region = region;
        if (Array.isArray(row.reply_list) && row.reply_list.length) {
          const replies = [];
          for (let j = 0; j < row.reply_list.length && replies.length < 3; j += 1) {
            const rep = row.reply_list[j];
            if (!rep || typeof rep !== "object") continue;
            const repText = cleanText(rep.content !== undefined ? rep.content : rep.text, 5000);
            if (!repText) continue;
            const reply = {
              id: String(rep.id),
              author: { name: cleanText(rep.nickname, 200) || "匿名用户" },
              text: repText
            };
            if (rep.user_id !== undefined && rep.user_id !== null) reply.author.id = String(rep.user_id);
            const repAt = toMillis(rep.created_at);
            if (repAt !== undefined) reply.createdAt = repAt;
            replies.push(reply);
          }
          if (replies.length) comment.replies = replies;
        }
        out.push(comment);
      }
      return { items: out, next: nextCursor(data.pagination) };
    }
  };

  return {
    media: media,
    home: home,
    catalog: catalog,
    search: search,
    feed: feed,
    comments: comments
  };
}
