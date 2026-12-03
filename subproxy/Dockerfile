# CLIProxyAPI: serves an Antigravity (Google AI Pro/Ultra) login as an
# OpenAI-compatible API to the worker only (no public route reaches it).
FROM docker.io/debian:bookworm-slim
ARG CPA_VERSION=8.1.10
ARG CPA_SHA256=ca57c78b58bbcb4078694c444caadc62d62a43311e185255e8524942ac705b69
RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates curl \
	&& curl -fsSL -o /tmp/cpa.tar.gz \
		"https://github.com/router-for-me/CLIProxyAPI/releases/download/v${CPA_VERSION}/CLIProxyAPI_${CPA_VERSION}_linux_amd64.tar.gz" \
	&& echo "${CPA_SHA256}  /tmp/cpa.tar.gz" | sha256sum -c - \
	&& mkdir -p /opt/cpa && tar -xzf /tmp/cpa.tar.gz -C /opt/cpa \
	&& rm /tmp/cpa.tar.gz && apt-get purge -y curl && rm -rf /var/lib/apt/lists/*
COPY entrypoint.sh /opt/cpa/entrypoint.sh
EXPOSE 8317
ENTRYPOINT ["/bin/sh", "/opt/cpa/entrypoint.sh"]
