# SPDX-FileCopyrightText: syuilo and misskey-project
# SPDX-License-Identifier: AGPL-3.0-only

FROM golang:1.24-alpine AS builder
WORKDIR /src
COPY go.mod ./
COPY cmd ./cmd
COPY internal ./internal
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/camp-media-go ./cmd/camp-media-go

FROM alpine:3.21
RUN apk add --no-cache ca-certificates ffmpeg wget
COPY --from=builder /out/camp-media-go /usr/local/bin/camp-media-go
USER nobody:nobody
EXPOSE 3090
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:3090/healthz >/dev/null || exit 1
ENTRYPOINT ["/usr/local/bin/camp-media-go"]
