import { appendFileSync } from 'node:fs';
const originalFetch = globalThis.fetch;
let progressPolls = 0;
globalThis.fetch = async (url, options) => {
  if (process.env.SYNTHETIC_ALLOW_LOOPBACK_LOCATION === '1') {
    const parsed = new URL(typeof url === 'string' ? url : url.toString());
    if (parsed.hostname === '127.0.0.1') {
      return originalFetch(url, options);
    }
  }
  appendFileSync(process.env.SYNTHETIC_CALLS, JSON.stringify({url, method:options.method, body:options.body && JSON.parse(options.body)}) + '\n');
  if (process.env.SYNTHETIC_SCENARIO === 'running-then-ready') {
    const path = new URL(url).pathname;
    if (options.method === 'POST' && path === '/datasets/v3/scrape') return new Response(JSON.stringify({snapshot_id:'synthetic-id'}), {status:202});
    if (options.method === 'GET' && path === '/datasets/v3/progress/synthetic-id') {
      progressPolls++;
      return new Response(JSON.stringify({status: progressPolls === 1 ? 'running' : 'ready'}), {status:200});
    }
    if (options.method === 'GET' && path === '/datasets/v3/snapshot/synthetic-id') return new Response(JSON.stringify([{name:'Synthetic place',place_id:'synthetic-place'}]), {status:200});
    throw new Error('Unexpected synthetic request');
  }
  if (process.env.SYNTHETIC_SCENARIO === 'numeric-retry') {
    if (options.method !== 'POST' || new URL(url).pathname !== '/datasets/v3/scrape') throw new Error('Unexpected synthetic request');
    return new Response(JSON.stringify({snapshot_id:'synthetic-id'}), {status:202, headers:{'retry-after':'3600'}});
  }
  if (process.env.SYNTHETIC_SCENARIO === 'retry-then-ready') {
    const path = new URL(url).pathname;
    if (options.method === 'POST' && path === '/datasets/v3/scrape') return new Response(JSON.stringify({snapshot_id:'synthetic-id'}), {status:202, headers:{'retry-after':'1'}});
    if (options.method === 'GET' && path === '/datasets/v3/progress/synthetic-id') return new Response(JSON.stringify({status:'ready'}), {status:200});
    if (options.method === 'GET' && path === '/datasets/v3/snapshot/synthetic-id') return new Response(JSON.stringify([{name:'Synthetic place',place_id:'synthetic-place'}]), {status:200});
    throw new Error('Unexpected synthetic request');
  }
  if (process.env.SYNTHETIC_SCENARIO === 'unsupported-retry') {
    if (options.method !== 'POST') throw new Error('Unexpected synthetic observation');
    return new Response(JSON.stringify({snapshot_id:'synthetic-id'}), {status:202, headers:{'retry-after':'Wed, 21 Oct 2015 07:28:00 GMT'}});
  }
  if (process.env.SYNTHETIC_SCENARIO === 'known-id') {
    const path = new URL(url).pathname;
    if (options.method === 'POST' && path === '/datasets/v3/scrape') return new Response(JSON.stringify({snapshot_id:'synthetic-id'}), {status:202});
    if (options.method === 'GET' && path === '/datasets/v3/progress/synthetic-id') {
      if (process.env.SYNTHETIC_PHASE === 'start') await new Promise(resolve => setTimeout(resolve, 4000));
      return new Response(JSON.stringify({status: process.env.SYNTHETIC_PHASE === 'pending' ? 'running' : 'ready'}), {status:200});
    }
    if (options.method === 'GET' && path === '/datasets/v3/snapshot/synthetic-id') return new Response(JSON.stringify([{name:'Synthetic place',place_id:'synthetic-place'}]), {status:200});
    throw new Error('Unexpected synthetic request');
  }
  if (process.env.SYNTHETIC_SCENARIO === 'known-snapshot-multicell') {
    const path = new URL(url).pathname;
    if (options.method === 'GET' && path === '/datasets/v3/progress/snap-0-0') {
      return new Response(JSON.stringify({status:'ready'}), {status:200});
    }
    if (options.method === 'GET' && path === '/datasets/v3/snapshot/snap-0-0') {
      return new Response(JSON.stringify([{name:'Seed Place',place_id:'place-0-0',lat:51,lon:-1}]), {status:200});
    }
    if (options.method === 'POST' && path === '/datasets/v3/scrape') {
      return new Response(JSON.stringify({snapshot_id:'snap-neighbor-1'}), {status:202});
    }
    if (options.method === 'GET' && path === '/datasets/v3/progress/snap-neighbor-1') {
      return new Response(JSON.stringify({status:'ready'}), {status:200});
    }
    if (options.method === 'GET' && path === '/datasets/v3/snapshot/snap-neighbor-1') {
      return new Response(JSON.stringify([{name:'Neighbor Place',place_id:'place-neighbor-1',lat:51.001,lon:-1}]), {status:200});
    }
    throw new Error('Unexpected synthetic request');
  }
  return new Response(JSON.stringify([]), {status:200, headers:{'content-type':'application/json'}});
};
