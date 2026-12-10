.PHONY: init update test dev-server dev-console dev-site build-site up down

init:
	git submodule update --init --recursive

update:
	git submodule update --remote --merge

test:
	cd hub-server && cargo test
	cd hub-console && npm ci && npm run typecheck && npm run build
	cd website && npm ci && npm run typecheck && npm run build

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
