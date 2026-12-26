// Only the isolated demonstration process imports this adapter. The production
// gateway never registers test accounts, overrides its directory or serves panel.js.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { app } from '../staff/server/app.mjs';
import { Sessions } from '../staff/server/session.mjs';

export function cabinet({ root, services, roles, directory, record, completion }) {
  const sessions = new Sessions();
  const hosts = new Map();
  const expires = 3600;
  function gateway(host) {
    if (hosts.has(host)) return hosts.get(host);
    const origin = new URL('http://' + host);
    const handler = app({ origin, services, identityUrl: 'identity', directoryUrl: 'directory' }, {}, {
      sessions, root: join(root, 'staff/dist'),
      async read(path) {
        if (!path.endsWith('index.html')) return readFile(path);
        const html = await readFile(path, 'utf8');
        return html.replace('</head>', '<link rel="stylesheet" href="/panel.css"><script type="module" src="/panel.js"></script></head>');
      },
      async send(url, init) {
        if (url === 'directory') return Response.json(directory());
        if (url === 'identity') {
          const { token } = JSON.parse(init.body);
          return Response.json({ active: !!roles[token], roles: roles[token], userId: token });
        }
        const start = Date.now();
        const response = await fetch(url, init);
        const service = Object.keys(services).find(key => new URL(services[key]).origin === url.origin);
        record({ time: new Date().toISOString(), service, method: init.method ?? 'GET',
          path: url.pathname, status: response.status, ms: Date.now() - start,
          role: init.headers.get('Authorization')?.replace('Bearer demo-', '') });
        // Only the stand, as an integration client, can ask Review about closure.
        if (response.ok && service === 'review' && url.pathname === '/review-queues') {
          const complete = await completion(url.searchParams.get('gameId'));
          if (complete !== undefined) return Response.json({ ...await response.json(), complete });
        }
        return response;
      },
    });
    hosts.set(host, handler);
    return handler;
  }

  return (req, res, path) => {
    const host = req.headers.host;
    if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host ?? '')) {
      res.writeHead(403); res.end(); return;
    }
    if (path === '/auth/login' && req.method === 'GET') {
      // The stand has no identity provider: return to the welcome screen where
      // the demo panel selects one of the test accounts instead of a bare 404.
      res.writeHead(302, { Location: '/' }); res.end(); return;
    }
    if (path === '/demo/switch') {
      const token = 'demo-' + req.headers['x-demo-role'];
      if (req.method !== 'POST' || req.headers.origin !== 'http://' + host ||
          !Object.hasOwn(roles, token) || token === 'demo-system') {
        res.writeHead(403); res.end(); return;
      }
      sessions.delete(req.headers.cookie?.match(/(?:^|;\s*)staff-session=([^;]+)/)?.[1]);
      const id = sessions.create({ actorId: token, token }, expires);
      res.writeHead(204, { 'Set-Cookie': 'staff-session=' + id + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + expires });
      res.end(); return;
    }
    return gateway(host)(req, res);
  };
}
