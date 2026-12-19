// Cloudflare Pages Function: GET /api/yahoo-route?url=<yahoo transit url>
//
// Fetches a Yahoo! Transit result page (or a yahoo.jp short URL that
// redirects to one) on the server side, extracts the route blocks from
// the page's __NEXT_DATA__ JSON and returns them in the same
// {stops, legs} shape the client-side Yahoo import parser consumes.
// Only Yahoo hosts are fetched, and the final (post-redirect) host must
// be transit.yahoo.co.jp.
//
// Route selection: a per-route share URL carries mtf=N (N = the route
// number on Yahoo's result list); Yahoo then embeds exactly that one
// route in the page, so the URL alone identifies the route. A plain
// search-result URL (no mtf) embeds several candidate routes and the
// client lets the user pick. How many candidates are embedded depends
// on the UA: a desktop UA gets only the first 3, a smartphone UA gets
// all of them (6 in testing), with identical fields — so fetch with a
// smartphone UA.
const ALLOWED_HOSTS = new Set([
  'yahoo.jp',
  'approach.yahoo.co.jp',
  'transit.yahoo.co.jp',
]);
const FETCH_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) ' +
  'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 ' +
  'Mobile/15E148 Safari/604.1';

function jsonResponse(status, obj) {
  return new Response(JSON.stringify(obj), {
    status: status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

// Yahoo appends disambiguation suffixes to some station names
// (橋本(神奈川県), 海老名(相鉄・小田急), 空港第２ビル(鉄道)) and uses
// full-width digits (羽田空港第３ターミナル). The dataset uses the plain
// names with half-width digits, so normalize before handing over.
function normStationName(name) {
  return name
    .replace(/[０-９Ａ-Ｚａ-ｚ]/g, (c) =>
      String.fromCharCode(c.charCodeAt(0) - 0xfee0)
    )
    .replace(/（[^）]*）\s*$/, '')
    .replace(/\([^)]*\)\s*$/, '')
    .trim();
}

export async function onRequestGet(context) {
  const reqUrl = new URL(context.request.url);
  const target = reqUrl.searchParams.get('url');
  if (!target) return jsonResponse(400, { error: 'url parameter required' });

  let u;
  try {
    u = new URL(target);
  } catch (e) {
    return jsonResponse(400, { error: 'invalid url' });
  }
  if (u.protocol !== 'https:' || !ALLOWED_HOSTS.has(u.hostname)) {
    return jsonResponse(400, { error: 'url not allowed' });
  }
  // An approach.yahoo.co.jp/r/<code> link without a src parameter is a
  // fixed campaign link that lands on an unrelated route; only follow it
  // when src names the actual target (which the share flow always sets).
  if (u.hostname === 'approach.yahoo.co.jp') {
    const src = u.searchParams.get('src');
    if (!src) return jsonResponse(400, { error: 'url not allowed' });
    try {
      u = new URL(src);
    } catch (e) {
      return jsonResponse(400, { error: 'invalid url' });
    }
    if (u.protocol !== 'https:' || !ALLOWED_HOSTS.has(u.hostname)) {
      return jsonResponse(400, { error: 'url not allowed' });
    }
  }

  let resp;
  try {
    resp = await fetch(u.toString(), {
      headers: {
        'User-Agent': FETCH_UA,
        'Accept-Language': 'ja',
        Accept: 'text/html,application/xhtml+xml',
      },
      redirect: 'follow',
    });
  } catch (e) {
    return jsonResponse(502, { error: 'fetch failed' });
  }
  if (!resp.ok) return jsonResponse(502, { error: 'upstream status ' + resp.status });

  let finalHost = '';
  let mtf = null;
  try {
    const fu = new URL(resp.url);
    finalHost = fu.hostname;
    const m = fu.searchParams.get('mtf');
    if (m && /^[1-9]\d*$/.test(m)) mtf = m;
  } catch (e) {
    /* resp.url is always absolute in Workers */
  }
  if (finalHost !== 'transit.yahoo.co.jp') {
    return jsonResponse(422, { error: 'not a transit result page' });
  }

  const html = await resp.text();
  const m = html.match(
    /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/
  );
  if (!m) return jsonResponse(422, { error: 'route data not found' });

  let data;
  try {
    data = JSON.parse(m[1]);
  } catch (e) {
    return jsonResponse(422, { error: 'route data parse failed' });
  }
  const pageProps =
    data && data.props && data.props.pageProps ? data.props.pageProps : {};
  const navi = pageProps.naviSearchParam || {};
  const featureList = Array.isArray(navi.featureInfoList)
    ? navi.featureInfoList
    : [];
  if (!featureList.length) return jsonResponse(422, { error: 'no routes' });

  const routes = [];
  for (let i = 0; i < featureList.length; i++) {
    const edges = (featureList[i].edgeInfoList || []).filter(
      (e) => e && e.stationName
    );
    if (edges.length < 2) continue;
    const stops = edges.map((e) => ({
      name: normStationName(e.stationName),
      kind: 'station',
    }));
    const legs = [];
    for (let j = 0; j < edges.length - 1; j++) {
      let name =
        edges[j].railNameExcludingDestination || edges[j].railName || '';
      // Fallback when only the destination-attached name is present
      // (e.g. ＪＲ横須賀線・津田沼行 -> ＪＲ横須賀線).
      if (!edges[j].railNameExcludingDestination) {
        name = name.replace(/・[^・]*行$/, '');
      }
      name = name.trim();
      // '同駅内徒歩' is Yahoo's within-station-complex walk (e.g.
      // Higashi-Nihombashi -> Bakuroyokucho): a walk leg, not a line.
      if (name === '徒歩' || name === '同駅内徒歩') legs.push({ walk: true });
      else if (name) legs.push({ name: name });
      else legs.push({});
    }
    routes.push({ no: String(i + 1), stops: stops, legs: legs });
  }
  if (!routes.length) return jsonResponse(422, { error: 'no routes' });

  // A share URL with mtf=N embeds only route N: report its real number
  // instead of the positional "1" so the client labels it correctly.
  if (mtf !== null && routes.length === 1) routes[0].no = mtf;

  return new Response(JSON.stringify({ routes: routes }), {
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'public, max-age=600',
    },
  });
}
