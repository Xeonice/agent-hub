.PHONY: init update test dev-server dev-console dev-site build-site pack-plugin helm-template patch-envd up down

init:
	git submodule update --init --recursive

update:
	git submodule update --remote --merge

test:
	cd hub-server && cargo test
	cd hub-console && npm ci && npm run typecheck && npm run build
	cd clients/dsh-cloud-workspace && npm install && npm run typecheck && npm test
	cd website && npm ci && npm run typecheck && npm run build

pack-plugin:
	cd clients/dsh-cloud-workspace && npm install && npm run pack:standalone

helm-template:
	helm template agent-platform deploy/helm/agent-platform -f deploy/helm/agent-platform/values-macmini.yaml > /dev/null
	helm template agent-platform deploy/helm/agent-platform -f deploy/helm/agent-platform/values-aliyun.yaml > /dev/null
	@echo "[ok] Helm templates rendered cleanly for both macmini and aliyun profiles."

patch-envd:
	bash scripts/patch-openkruise-envd-isnotfc.sh

dev-server:
	cd hub-server && STORE_MODE=memory WORKSPACE_STORAGE_MODE=memory PORT=3100 cargo run

dev-console:
	cd hub-console && npm install && npm run dev

dev-site:
	cd website && npm install && npm run dev

build-site:
	cd website && npm install && npm run typecheck && npm run build

up:
	docker compose up --build -d

down:
	docker compose down
