# Cyrus container image. See docs/CONTAINER.md.
#
# Holds tools only. Browsers, the agy CLI and the built fork live on the /data
# volume and are installed by start.sh. No key or variable value is baked in.
#
# Build:  docker build -t cyrus:local deploy/container
#         podman build -t cyrus:local deploy/container

# node:22-bookworm, pinned by digest (multi-arch index).
FROM node:22-bookworm@sha256:a9d1a8d55c021ed343f07bf360b214da01a663c00e1ea1ab925e64b296611a31

# Not NODE_VERSION: the base image sets that variable to its own Node version.
ARG CYRUS_NODE_VERSION=24.24.0
ARG NODE_SHA256_AMD64=e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17
ARG NODE_SHA256_ARM64=1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31
ARG GH_VERSION=2.106.0

# System packages (signed by Debian): tini, jq, socat, bubblewrap, postgresql,
# python3, zip and the libraries Chromium needs.
RUN apt-get update \
	&& DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
		tini jq socat bubblewrap postgresql python3 zip unzip xz-utils ca-certificates curl git procps \
		libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 libdbus-1-3 \
		libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libxext6 libx11-6 \
		libx11-xcb1 libxcb1 libxshmfence1 libgbm1 libpango-1.0-0 libcairo2 libasound2 \
		libatspi2.0-0 libexpat1 libglib2.0-0 fonts-liberation fonts-noto-color-emoji \
	&& rm -rf /var/lib/apt/lists/*

# Node, checked against the pinned checksum. Same folder name as start.sh
# expects when it finds the wanted version already on PATH.
RUN set -eux; \
	arch="$(dpkg --print-architecture)"; \
	case "$arch" in \
		amd64) a=x64; sum="$NODE_SHA256_AMD64" ;; \
		arm64) a=arm64; sum="$NODE_SHA256_ARM64" ;; \
		*) echo "unsupported architecture $arch"; exit 1 ;; \
	esac; \
	f="node-v${CYRUS_NODE_VERSION}-linux-${a}.tar.xz"; \
	curl -fsSLo "/tmp/$f" "https://nodejs.org/dist/v${CYRUS_NODE_VERSION}/$f"; \
	echo "$sum  /tmp/$f" | sha256sum -c -; \
	mkdir -p "/opt/node-v${CYRUS_NODE_VERSION}"; \
	tar -xJf "/tmp/$f" -C "/opt/node-v${CYRUS_NODE_VERSION}" --strip-components=1; \
	rm "/tmp/$f"; \
	"/opt/node-v${CYRUS_NODE_VERSION}/bin/node" --version

ENV PATH="/opt/node-v${CYRUS_NODE_VERSION}/bin:${PATH}"

# gh, checked against the checksums published with the release.
RUN set -eux; \
	arch="$(dpkg --print-architecture)"; \
	n="gh_${GH_VERSION}_linux_${arch}"; \
	cd /tmp; \
	curl -fsSLO "https://github.com/cli/cli/releases/download/v${GH_VERSION}/${n}.tar.gz"; \
	curl -fsSLo checksums.txt "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_checksums.txt"; \
	grep " ${n}.tar.gz\$" checksums.txt > sum.txt; \
	sha256sum -c sum.txt; \
	tar -xzf "${n}.tar.gz"; \
	install -m 755 "${n}/bin/gh" /usr/local/bin/gh; \
	rm -rf "${n}" "${n}.tar.gz" checksums.txt sum.txt; \
	gh --version

ENV HOME=/data/home \
	PLAYWRIGHT_BROWSERS_PATH=/data/home/ms-playwright \
	GH_VERSION=${GH_VERSION} \
	CYRUS_NODE_VERSION=${CYRUS_NODE_VERSION}

COPY start.sh /start.sh
RUN chmod 755 /start.sh

VOLUME ["/data"]
EXPOSE 3456
STOPSIGNAL SIGTERM

CMD ["bash", "/start.sh"]
