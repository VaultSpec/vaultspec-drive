.PHONY: up down reset logs test big
up:    ; docker compose up -d --build --wait
down:  ; docker compose down
reset: ; docker compose down -v
logs:  ; docker compose logs -f --tail=100
test:  ; cd server && npm test
big:   ; cd server && npm run test:big
