# depreview: the Pi coding agent, this repository's reviewer on top of it, and
# the tools a Flux repository's validation script needs.
#
#   docker build -t depreview .                  # with the Flux validation tools
#   docker build -t depreview --target base .    # reviewer only
#   docker build --target test .                 # run the unit and end-to-end tests
#
# The image runs as root on purpose. "depreview review" drops to the
# unprivileged "reviewer" user for everything that touches the pull request
# (the validation command and the agent), and needs root to do that.

FROM node:24-bookworm-slim AS base

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git jq ripgrep \
 && rm -rf /var/lib/apt/lists/*

# renovate: datasource=npm depName=@earendil-works/pi-coding-agent
ARG PI_VERSION=1.8.0
RUN npm install -g --ignore-scripts "@earendil-works/pi-coding-agent@${PI_VERSION}" \
 && npm cache clean --force

RUN useradd --create-home --uid 10001 reviewer

COPY package.json /opt/depreview/package.json
COPY bin /opt/depreview/bin
COPY lib /opt/depreview/lib
COPY agent /opt/depreview/agent
# The reviewer user must be able to read the extension, prompt and skills.
RUN chmod -R a+rX /opt/depreview \
 && chmod a+x /opt/depreview/bin/depreview.mjs \
 && ln -s /opt/depreview/bin/depreview.mjs /usr/local/bin/depreview

ENV DEPREVIEW_HOME=/opt/depreview
CMD ["depreview", "--help"]


# The test suite, run against the image's own Pi: docker build --target test .
FROM base AS test
COPY test /opt/depreview/test
RUN cd /opt/depreview && node --test test/*.test.mjs && node --test test/e2e/*.test.mjs


# Each tool's release tag and the SHA-256 its download is checked against.
# flate's is the SHA-256 of the release's .sha256 checksum file, which in turn
# verifies the archive.
FROM base AS flux-tools
# renovate: datasource=github-releases depName=home-operations/flate
ARG FLATE_VERSION=v0.8.2
ARG FLATE_SHA256=52575e38ced9882563a7b7fa358c17f863cf394a134a1990e449204a3a3ba7f5
# renovate: datasource=github-releases depName=yannh/kubeconform
ARG KUBECONFORM_VERSION=v0.8.0
ARG KUBECONFORM_SHA256=9bc2bffbf71f261128533edaf912153948b7ff238f9a531ae6d34466ec287883
# renovate: datasource=github-releases depName=mikefarah/yq
ARG YQ_VERSION=v4.54.3
ARG YQ_SHA256=129534601871538efe0ba4c5e62a34fb1d5f469bcb975c4fddeb467d82974973
WORKDIR /tmp/tools
RUN set -eu; mkdir /out; \
    base="https://github.com/home-operations/flate/releases/download/${FLATE_VERSION}"; \
    archive="flate_${FLATE_VERSION#v}_linux_amd64.tar.gz"; \
    curl -fsSLO "$base/$archive.sha256"; \
    echo "${FLATE_SHA256}  $archive.sha256" | sha256sum -c -; \
    curl -fsSLO "$base/$archive"; \
    echo "$(cut -c1-64 "$archive.sha256")  $archive" | sha256sum -c -; \
    tar -xzf "$archive" -C /out flate; \
    curl -fsSLO "https://github.com/yannh/kubeconform/releases/download/${KUBECONFORM_VERSION}/kubeconform-linux-amd64.tar.gz"; \
    echo "${KUBECONFORM_SHA256}  kubeconform-linux-amd64.tar.gz" | sha256sum -c -; \
    tar -xzf kubeconform-linux-amd64.tar.gz -C /out kubeconform; \
    curl -fsSLO "https://github.com/mikefarah/yq/releases/download/${YQ_VERSION}/yq_linux_amd64"; \
    echo "${YQ_SHA256}  yq_linux_amd64" | sha256sum -c -; \
    install -m 755 yq_linux_amd64 /out/yq


FROM base AS flux
COPY --from=flux-tools /out/flate /out/kubeconform /out/yq /usr/local/bin/
