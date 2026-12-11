FROM node:26.14.0-alpine@sha256:0b8e30cad39525bc7475b098af04fae90f37a981945a51bc129288087ec9129f AS build
ARG ADT_RUNTIME_REVISION=development
WORKDIR /source/adt-runtime
COPY adt-runtime/package.json adt-runtime/package-lock.json adt-runtime/tsconfig.json adt-runtime/release.json ./
RUN npm install -g "$(node -p 'require("./package.json").packageManager')" && npm ci
COPY adt-runtime/src ./src
COPY adt-runtime/scripts/bundle-application.mjs ./scripts/bundle-application.mjs
COPY adt-runtime/application-inputs.json ./application-inputs.json
COPY lib ../lib
COPY tsconfig.json ../tsconfig.json
COPY codex-runner/release.json ../codex-runner/release.json
COPY codex-runner/src/runner-failure-contract.ts codex-runner/src/agent-resources-contract.ts codex-runner/src/agent-plan.ts ../codex-runner/src/
RUN npm run build && npm prune --omit=dev

FROM node:26.14.0-alpine@sha256:0b8e30cad39525bc7475b098af04fae90f37a981945a51bc129288087ec9129f
ARG ADT_RUNTIME_REVISION=development
ENV NODE_ENV=production
WORKDIR /runtime
RUN printf '%s' "$ADT_RUNTIME_REVISION" > /runtime/REVISION
COPY --from=build --chown=node:node /source/adt-runtime/package.json ./package.json
COPY --from=build --chown=node:node /source/adt-runtime/node_modules ./node_modules
COPY --from=build --chown=node:node /source/adt-runtime/dist ./dist
COPY --from=build --chown=node:node /source/adt-runtime/release.json ./release.json
COPY --chown=node:node adt-runtime/migrations ./migrations
USER node
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 CMD ["node","-e","fetch('http://127.0.0.1:'+(process.env.ADT_RUNTIME_PORT??8080)+'/healthz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]
CMD ["node","dist/server.js"]
