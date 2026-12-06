FROM rust:1.85-alpine AS builder
RUN apk add --no-cache musl-dev
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN cargo build --offline --locked --release

FROM alpine:3.21
COPY --from=builder /src/target/release/camp-native-rs /usr/local/bin/camp-native-rs
USER nobody
ENTRYPOINT ["camp-native-rs"]
