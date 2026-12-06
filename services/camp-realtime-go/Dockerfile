FROM golang:1.24-alpine AS build
WORKDIR /src
COPY . .
ENV CGO_ENABLED=0
RUN go test ./... && go build -trimpath -o /camp-realtime-go ./cmd/camp-realtime-go

FROM alpine:3.21
RUN apk add --no-cache ca-certificates
COPY --from=build /camp-realtime-go /usr/local/bin/camp-realtime-go
USER nobody
ENV CAMP_LISTEN_ADDR=:8080
EXPOSE 8080
ENTRYPOINT ["camp-realtime-go"]
