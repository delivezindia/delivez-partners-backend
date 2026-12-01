# Delivez One ⇄ rider fleet

Delivez One (customer bookings, `delivez_one_app_backend`) sends paid **Courier**, **Forget Something** and **Return Pickup** bookings to the rider fleet (this API). The fleet sends every status change back.

Both directions are signed server-to-server calls:
- `x-delivez-timestamp`: unix seconds;
- `x-delivez-signature`: hex HMAC-SHA256 of `"<timestamp>.<raw body>"`, keyed with a shared secret. Older than 5 minutes is refused.

## Settings

| Server | Setting | Value |
|---|---|---|
| Rider fleet (core API) | `ONE_BRIDGE_SECRET` | the shared secret (long, random) |
| Rider fleet | `ONE_BRIDGE_URL` | `https://<delivez-one-host>/api/v1/integrations/riders/status` |
| Delivez One | `RIDER_BRIDGE_SECRET` | the same shared secret |
| Delivez One | `RIDER_BRIDGE_URL` | `https://<rider-fleet-host>/v1/integrations/one/jobs` |

Without these, nothing is sent:
- Delivez One logs "Rider bridge off".
- The fleet queues its updates until they are set.

## Delivez One → rider fleet

| Call | |
|---|---|
| `POST /v1/integrations/one/jobs` | A confirmed booking becomes a rider job. Sending it again returns the same job. Reply: `{ taskId, status, pickupCode, deliveryCode, module, created }`. |
| `POST /v1/integrations/one/jobs/:service/:bookingId/cancel` `{ reason }` | The customer cancelled. Allowed until pickup (`409 ALREADY_PICKED_UP` after). |
| `GET /v1/integrations/one/jobs/:service/:bookingId` | Where the delivery stands (signature over an empty body). |

**How bookings are sent:** Delivez One sweeps every 15 seconds, and is also nudged right after a booking is made, paid or cancelled. A booking goes once it is:

| Service | Sent when |
|---|---|
| Courier | `CONFIRMED` and paid / pay-on-delivery |
| Forget Something | `CONFIRMED` (paid or pay-on-delivery) |
| Return Pickup | `CONFIRMED` / `PICKUP_SCHEDULED` (paid, wallet or pay-at-pickup) |

**Codes and coordinates:**
- Each booking keeps its pickup and delivery codes. Forget Something and Return Pickup use `pickupOtp` / `deliveryOtp`; Courier uses `metadata.riderCodes`.
- A booking without map coordinates is not sent. Its row in `rider_dispatch_links` is `FAILED` with the reason.

**Cash:** cash at the drop applies to Courier and Forget Something pay-on-delivery bookings. Return Pickup "pay at pickup" is written into the pickup instructions for the rider; it isn't tracked as cash yet.

## Rider fleet → Delivez One

`POST /api/v1/integrations/riders/status`, one call per change, in order per booking. The call carries `x-delivez-event-id`, and applying the same event twice changes nothing.

| Event | Courier | Forget Something | Return Pickup |
|---|---|---|---|
| `ASSIGNED` | `PICKUP_ASSIGNED` | `PARTNER_ASSIGNED` (+ partner name, phone, vehicle) | `PARTNER_ON_THE_WAY` (+ partner) |
| `ARRIVED_AT_PICKUP` | — | `PICKUP_IN_PROGRESS` | `ARRIVED_AT_PICKUP` |
| `PICKED_UP` | `PICKED_UP` | `PICKED_UP` (+ pickup OTP verified) | `PICKED_UP` (+ pickup OTP verified) |
| `IN_TRANSIT`, `ARRIVED_AT_DROP` | `IN_TRANSIT` | `IN_TRANSIT` | `IN_TRANSIT` / `AT_DESTINATION` |
| `DELIVERED` | `DELIVERED` + `podData` | `DELIVERED` (+ delivery OTP verified) | `DELIVERED` (+ proof in `context.riderPod`) |
| `FAILED` | `DELIVERY_FAILED` | `DELIVERY_FAILED` | `DELIVERY_FAILED` |
| `UNASSIGNED` (ops removed the rider) | back to `CONFIRMED` | back to `CONFIRMED` | back to `CONFIRMED` |

Each update also carries:
- `rider { name, phone, code, vehicle, lat, lng }`;
- `pickup { at, handedOverBy, photoUrl }`;
- `pod { mode, proofType, receivedBy, place, photoUrl, codeVerified, cashCollected, codMode, at }`;
- `failure`.

Photo links are valid for 7 days. Courier keeps the rider and the timeline in `metadata.rider` / `metadata.riderTimeline`; Return Pickup keeps them in `context`.

Updates the fleet couldn't deliver are retried: 15 s, 30 s, 1 min, and so on, up to 30 minutes apart, then given up after 20 tries. They are kept in `one_callbacks`.

## Database changes

| Server | Migration |
|---|---|
| Rider fleet | `20261130090000_delivez_one_jobs`: `one_jobs`, `one_callbacks` |
| Delivez One | `20261130090000_rider_fleet_bridge`: `rider_dispatch_links`, `rider_bridge_events`, and `DELIVERY_FAILED` in the courier, forget-something and return-pickup status lists |

## Airport Luggage and Confidential

| | Airport Luggage (Luggage Go) | Confidential (Vault Doc) |
|---|---|---|
| Sent when | `status = BOOKING_CONFIRMED` and paid (`paymentStatus = PAID`), or cash to the agent (`CASH` — the rider is told to collect it at pickup) | `status = CONFIRMED` and paid / not required, or pay on delivery (the rider collects it) |
| Codes | the booking's `pickupOtp` / `deliveryOtp` | `rider_data.codes` (shown to the customer on `GET /confidential-courier/bookings/:id` as `handoverCodes`) |
| No map pin | the address is geocoded once and saved on the booking | the same, on the booking address |
| Rider module | `airportLuggage` | `confidential` |
| Pickup | every bag tagged + sealed, weights checked | envelope sealed, seal number recorded |
| Drop | every tag scanned, seals intact, receiver's name + photo | same seal, recipient's photo ID (type + last 4), name + photo |
| Statuses | AGENT_ASSIGNED · PICKUP_IN_PROGRESS · LUGGAGE_PICKED · IN_TRANSIT · OUT_FOR_DELIVERY · DELIVERED · DELIVERY_FAILED | PICKUP_ASSIGNED · PICKED_UP · IN_TRANSIT · DELIVERED · DELIVERY_FAILED (the Vault Doc booking follows in lowercase) |
| Tracking / POD | `driverDetails`, `currentMilestoneIndex` with real milestone times, `podData` (pickup tags, receiver, photo, bag scan) | `rider_data` → the tracking page's executive and seal number, the POD page's seal, executive, receiver, ID type and photos |

Database (Delivez One): migration `20261201100000_rider_bridge_luggage_confidential` adds `DELIVERY_FAILED` to the confidential statuses and the `rider_data` column. Core API: migration `20261201090000_one_luggage_confidential` adds the two services.
