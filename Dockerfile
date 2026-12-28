# TinyGate 服务端（Go 后端 + 静态网页控制台）
# 构建上下文为 TinyGate-Server 根目录：docker build -t tinygate-server .

ARG GO_IMAGE=golang:1.24-alpine
ARG RUNTIME_IMAGE=alpine:3.20

FROM ${GO_IMAGE} AS build
WORKDIR /src
COPY backend/go.mod backend/go.sum ./
RUN go mod download
COPY backend/ ./
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/tinygate .

FROM ${RUNTIME_IMAGE}
RUN apk add --no-cache ca-certificates tzdata
WORKDIR /app
COPY --from=build /out/tinygate /app/tinygate
COPY web /app/web
ENV TG_ADDR=:8080
ENV TG_WEB_DIR=/app/web
EXPOSE 8080
ENTRYPOINT ["/app/tinygate"]
