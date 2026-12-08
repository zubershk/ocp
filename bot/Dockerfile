# Stage 1: Build
FROM golang:1.27.4-alpine3.24@sha256:70bd7ddea8b6cbe5d6943cde279d6b67feb10cc924fb9100d1d8757c1575b280 AS builder
RUN apk add --no-cache git
WORKDIR /app
COPY bot/go.mod bot/go.sum ./
RUN go mod download
COPY bot/ .
RUN CGO_ENABLED=0 GOOS=linux go build -ldflags="-s -w" -o bot-ocp .

# Stage 2: Runtime
FROM alpine:3.20.3@sha256:1e42bbe2508154c9126d48c2b8a75420c3544343bf86fd041fb7527e017a4b4a
RUN apk add --no-cache ca-certificates tzdata wget
WORKDIR /app
ENV GIN_MODE=release
COPY --from=builder /app/bot-ocp .
COPY bot/migrations/ ./migrations/
RUN mkdir -p uploads data && chown -R nobody:nobody /app
EXPOSE 8090
USER nobody
CMD ["./bot-ocp"]
