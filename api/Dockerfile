# Build context: the app folder (needs web/ and api/).
FROM node:22-alpine AS web
WORKDIR /src
COPY package.json ./
COPY scripts ./scripts
COPY web ./web
RUN node scripts/build-web.mjs

FROM golang:1.26-alpine AS api
WORKDIR /src
COPY api/go.mod api/go.sum ./
RUN go mod download
COPY api/*.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /api .

FROM gcr.io/distroless/static-debian12
COPY --from=api /api /api
COPY --from=web /src/dist /srv/web
ENV DATA_DIR=/data WEB_DIR=/srv/web LEGACY_DIR=/import
EXPOSE 8080
ENTRYPOINT ["/api"]
