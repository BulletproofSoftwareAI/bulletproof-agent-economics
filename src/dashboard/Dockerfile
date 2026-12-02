FROM node:26-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5 AS build
WORKDIR /app
COPY package*.json ./
# `npm ci` installs exactly what package-lock.json resolves, and fails if the
# lock and manifest disagree. `npm install` was free to pick newer transitive
# versions at build time, so two builds of the same commit could ship different
# dependency trees (OpenSSF Scorecard pinned-dependencies / npmCommand).
RUN npm ci
COPY . .
RUN npm run build

# nginx-unprivileged runs as the non-root `nginx` user (UID 101) and listens on
# 8080 by default — no root needed at runtime (dockle DS-0002 / opengrep
# missing-user). Same envsubst-on-/etc/nginx/templates entrypoint as nginx:alpine.
# Digest pinned 2026-10-29 (index digest from `docker buildx imagetools inspect`).
FROM nginxinc/nginx-unprivileged:alpine@sha256:b5047b9b76845eac124358373c6852377c52e4b05834a47647e955dd91cb8f1e
COPY --from=build /app/dist /usr/share/nginx/html

# Template config — ${ECONOMICS_DASHBOARD_TOKEN} is substituted at container start
# by Docker's nginx entrypoint (envsubst on /etc/nginx/templates/*.conf.template).
# The base image already provisions /etc/nginx/templates; only clear the default
# server block that would otherwise also listen on 8080.
# `apk upgrade` pulls Alpine security fixes published after the pinned digest
# (the pin alone shipped fixable HIGHs in curl, libcurl and brotli-libs).
USER root
RUN apk upgrade --no-cache && rm -f /etc/nginx/conf.d/default.conf
USER nginx
# Host names this dashboard answers to (nginx server_name, space separated).
# Requests for any other Host are dropped, which stops a DNS-rebinding page from
# reaching the token-injecting proxy. Override with -e when serving the
# dashboard under another name.
ENV ECONOMICS_DASHBOARD_SERVER_NAME="localhost 127.0.0.1 [::1]"
COPY <<'EOF' /etc/nginx/templates/default.conf.template
map $http_upgrade $connection_upgrade { default upgrade; "" close; }
# Any Host not listed in ECONOMICS_DASHBOARD_SERVER_NAME: close without a reply.
server {
  listen 8080 default_server;
  server_name _;
  return 444;
}
server {
  listen 8080;
  server_name ${ECONOMICS_DASHBOARD_SERVER_NAME};
  root /usr/share/nginx/html;
  index index.html;

  # Docker's embedded DNS at 127.0.0.11. Without a resolver + a variable in
  # proxy_pass, nginx resolves economics-api once at config load and caches
  # that IP for the container's lifetime — so every time economics-api gets
  # recreated (a normal `docker compose up --build economics-api`), this
  # dashboard starts 502ing on every request until it is ALSO restarted.
  # The resolver + variable combination forces nginx to re-resolve per
  # request instead of caching indefinitely.
  resolver 127.0.0.11 valid=10s;

  # "<Origin>|<Host>", matched in location /economics.
  set $economics_origin_check "$http_origin|$http_host";

  # Auto-inject Authorization for the dashboard so the user never sees a login.
  # Token sourced from ECONOMICS_DASHBOARD_TOKEN env at container start.
  # Because every request through here is authenticated by nginx, not by the
  # caller, the proxy is read-only and same-origin:
  #  - only GET and HEAD pass (the dashboard polls with GET, and a WebSocket
  #    upgrade is a GET), so no state-changing call is ever auto-authenticated;
  #  - a request that carries an Origin header must come from this dashboard's
  #    own host. WebSockets are not covered by CORS, so without this any web
  #    page could open /economics/stream here and read the live stream.
  location /economics {
    limit_except GET { deny all; }
    if ($economics_origin_check !~ "^(\|.*|https?://([^|]+)\|\2)$") { return 403; }
    set $economics_upstream http://economics-api:8097;
    proxy_pass $economics_upstream;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    # Origin was checked above; the API keeps its own allowlist for browsers
    # that reach it directly, so it is not forwarded.
    proxy_set_header Origin "";
    proxy_set_header Authorization "Bearer ${ECONOMICS_DASHBOARD_TOKEN}";
    proxy_read_timeout 86400s;
  }

  location / {
    try_files $uri /index.html;
  }
}
EOF

EXPOSE 8080
CMD ["nginx", "-g", "daemon off;"]
