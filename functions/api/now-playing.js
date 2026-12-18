const CACHE_SECONDS = 120;
const SHOW = 4;   // always try to list this many games

export async function onRequestGet(context) {
  const { request, env, waitUntil } = context;
  const cache = caches.default;
  const cacheKey = new Request(new URL(request.url).origin + '/api/now-playing');

  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  const base = 'https://api.steampowered.com';
  const key = env.STEAM_API_KEY, id = env.STEAM_ID;
  const art = appid => `https://cdn.akamai.steamstatic.com/steam/apps/${appid}/header.jpg`;

  // Newer games are not always stored at the standard address, so check it and fall back to Steam's store
  async function resolveCover(appid) {
    const standard = art(appid);
    try {
      const head = await fetch(standard, { method: 'HEAD' });
      if (head.ok) return standard;
    } catch (e) { /* try the store instead */ }
    try {
      const r = await fetch(`https://store.steampowered.com/api/appdetails?appids=${appid}&filters=basic`);
      if (r.ok) {
        const url = (await r.json())?.[appid]?.data?.header_image;
        if (url) return url;
      }
    } catch (e) { /* use the standard address */ }
    return standard;
  }

  try {
    // Both Steam calls run at the same time
    const [sumRes, recRes] = await Promise.all([
      fetch(`${base}/ISteamUser/GetPlayerSummaries/v2/?key=${key}&steamids=${id}`),
      fetch(`${base}/IPlayerService/GetRecentlyPlayedGames/v1/?key=${key}&steamid=${id}&count=${SHOW}`)
    ]);
    if (!sumRes.ok || !recRes.ok) throw new Error('Steam request failed');

    const player = (await sumRes.json()).response?.players?.[0];
    const recent = (await recRes.json()).response?.games || [];   // played in the last 2 weeks

    const now = player?.gameid
      ? { name: player.gameextrainfo || 'a game', cover: art(player.gameid), platform: 'Steam' }
      : null;

    // Games from the last 2 weeks come first
    const list = recent.slice(0, SHOW).map(g => ({
      appid: g.appid, name: g.name, mins: g.playtime_2weeks || 0, last: 0
    }));

    // Not enough? Fill the rest with whatever you played most recently before that
    if (list.length < SHOW) {
      try {
        const ownRes = await fetch(
          `${base}/IPlayerService/GetOwnedGames/v1/?key=${key}&steamid=${id}&include_appinfo=1&include_played_free_games=1`
        );
        if (ownRes.ok) {
          const owned = (await ownRes.json()).response?.games || [];
          const have = new Set(list.map(g => g.appid));
          owned
            .filter(g => g.rtime_last_played > 0 && !have.has(g.appid))
            .sort((a, b) => b.rtime_last_played - a.rtime_last_played)
            .slice(0, SHOW - list.length)
            .forEach(g => list.push({ appid: g.appid, name: g.name, mins: 0, last: g.rtime_last_played }));
        }
      } catch (e) { /* the fill-in list is optional, so ignore a failure here */ }
    }

    // Work out the right picture for each game, all at once
    const [nowCover, ...covers] = await Promise.all([
      now ? resolveCover(player.gameid) : null,
      ...list.map(g => resolveCover(g.appid))
    ]);
    if (now) now.cover = nowCover;

    const data = {
      isLive: !!now,
      now,
      recent: list.map((g, i) => ({
        name: g.name,
        cover: covers[i],
        hours: Math.round(g.mins / 60 * 10) / 10,
        last: g.last,   // unix seconds, 0 for games from the last 2 weeks
        platform: 'Steam'
      }))
    };

    const res = new Response(JSON.stringify(data), {
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': `public, max-age=60, s-maxage=${CACHE_SECONDS}`
      }
    });
    waitUntil(cache.put(cacheKey, res.clone()));   // only successful results are cached
    return res;
  } catch (e) {
    return new Response(JSON.stringify({ isLive: false, now: null, recent: [], error: true }), {
      status: 502, headers: { 'Content-Type': 'application/json' }
    });
  }
}