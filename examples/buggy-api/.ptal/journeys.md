# API Journeys

- **buyer-a**: `drive auth header X-User alice`, create an order (`POST /api/orders`), signal `order-created`, run `drive race 4 POST /api/orders`, and send malformed JSON.
- **buyer-b**: `drive auth header X-User bob`, wait for `order-created`, and attempt `GET /api/orders/1`.
- **chaos-api**: Test `POST /api/orders` under `write-500` and `flaky` presets.
