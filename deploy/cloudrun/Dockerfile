# 微信云托管用的反向代理容器
# 作用：为小程序提供一个 HTTPS/WSS 的合法域名，请求转发到现有 ECS 后端
FROM nginx:1.27-alpine

RUN rm -f /etc/nginx/conf.d/default.conf
COPY nginx.conf /etc/nginx/conf.d/default.conf

EXPOSE 80
