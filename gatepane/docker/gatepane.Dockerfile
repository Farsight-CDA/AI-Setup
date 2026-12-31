# Its configuration goes to /etc/gatepane/gatepane.yaml, and /data has to be writable for user 10001.
FROM ubuntu:26.04 AS build
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates clang git lld && rm -rf /var/lib/apt/lists/*
ARG BLOOD_VERSION=0.0.26
ARG BLOOD_SHA256=48d8559540831112ae35d5699db990eec5176566eee8e3ac29505fd34e62c1e6
ADD --checksum=sha256:${BLOOD_SHA256} \
    https://github.com/anomalyco/blood/releases/download/v${BLOOD_VERSION}/blood-${BLOOD_VERSION}-linux-x86_64.tar.gz /tmp/blood.tar.gz
RUN mkdir /opt/blood && tar -xzf /tmp/blood.tar.gz -C /opt/blood && rm /tmp/blood.tar.gz \
    && ln -s "$(find /opt/blood -name blood -type f | head -1)" /usr/local/bin/blood
WORKDIR /build
COPY package.blood package.lock ./
COPY src src
RUN blood build -o /build/gatepane

FROM node:26.15.0-bookworm-slim AS web
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web .
RUN npm run build

FROM ubuntu:26.04
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
COPY --from=build /build/gatepane /usr/local/bin/gatepane
COPY --from=web /web/*.html /web/*.css /web/*.js /usr/share/gatepane/web/
COPY packages /usr/share/gatepane/packages
USER 10001:10001
CMD ["gatepane", "/etc/gatepane/gatepane.yaml"]
