# ADT-owned image recipe; third_party/adrian remains an unmodified upstream snapshot.
FROM golang:1.27.5-bookworm@sha256:d4287285014a0f2664e06158c254c19ac707abbdc2120e66cf6a5b6b6d29ed8f AS build
WORKDIR /src
COPY third_party/adrian/backend/go.mod third_party/adrian/backend/go.sum ./
RUN go mod download
COPY third_party/adrian/backend/ ./
ENV CGO_ENABLED=0 GOOS=linux
RUN go build -trimpath -ldflags="-s -w" -o /out/adrian ./cmd/adrian

FROM gcr.io/distroless/static-debian12@sha256:d75cdd72874d4790092fcb1b058493ecf6bb5bf2b2b897045b00ff01d91843f2
COPY --from=build /out/adrian /adrian
COPY third_party/adrian/LICENSE /licenses/Adrian-LICENSE
VOLUME ["/data", "/models"]
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=5s --retries=6 CMD ["/adrian", "healthcheck"]
ENTRYPOINT ["/adrian"]
