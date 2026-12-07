# Build the tsnet .aar the ferry APK embeds.
#
# Requirements:
#   - Go 1.24+
#   - Android SDK with an NDK (ANDROID_HOME or ANDROID_SDK_ROOT set)
#   - gomobile + gobind (make tools)
#
# The .aar is not committed: it is ~40 MB of per-architecture native code.

AAR        ?= ../android/app/libs/tsnetferry.aar
TARGETS    ?= android/arm64,android/arm,android/amd64
ANDROID_API ?= 26
# Prefer a gomobile on PATH (a packaged one, e.g. nixpkgs' pkgs.gomobile) and
# fall back to what `make tools` installs into GOPATH. Without the PATH probe a
# declaratively installed gomobile is ignored in favour of a stale GOPATH copy.
GOMOBILE   ?= $(shell command -v gomobile 2>/dev/null || echo $(shell go env GOPATH)/bin/gomobile)

.PHONY: all aar tools test vet fmt clean doctor

all: aar

## install gomobile and record gobind as a module tool (gomobile requires both)
tools:
	go install golang.org/x/mobile/cmd/gomobile@latest
	go get -tool golang.org/x/mobile/cmd/gobind

## build the .aar straight into the Android project's libs/ directory
aar:
	@mkdir -p $(dir $(AAR))
	$(GOMOBILE) bind \
		-target=$(TARGETS) \
		-androidapi $(ANDROID_API) \
		-javapkg dev.ferry \
		-o $(AAR) \
		.
	@echo "wrote $(AAR)"

## arm64 only: much faster while iterating
aar-arm64:
	@mkdir -p $(dir $(AAR))
	$(GOMOBILE) bind -target=android/arm64 -androidapi $(ANDROID_API) -javapkg dev.ferry -o $(AAR) .

test:
	go test ./...

vet:
	go vet ./...

fmt:
	gofmt -w .

## check the toolchain before blaming the code
doctor:
	@echo "go:          $$(go version 2>/dev/null || echo MISSING)"
	@echo "gomobile:    $$([ -x $(GOMOBILE) ] && echo $(GOMOBILE) || echo 'MISSING - run: make tools')"
	@echo "ANDROID_HOME: $${ANDROID_HOME:-$${ANDROID_SDK_ROOT:-MISSING}}"
	@echo "ndk:         $$(ls -d $${ANDROID_HOME:-$$ANDROID_SDK_ROOT}/ndk/* 2>/dev/null | tail -1 || echo 'MISSING - sdkmanager --install "ndk;29.0.14206865"')"

clean:
	rm -f $(AAR) $(basename $(AAR))-sources.jar
