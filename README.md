# OPD Token Allocation Engine

Backend assignment for MEDOC HEALTH. This service implements a clear, interview-friendly OPD token allocation engine with strict priorities, preemption, waitlists, and simple dynamic rebalancing. The entire solution lives in `index.js` for readability.

## What the Code Does (matches `index.js`)
- Uses in-memory stores for doctors, slots, tokens, and waitlists.
- Enforces per-slot hard capacity, with emergency overflow allowed.
- Allocates by strict priority: Emergency > Paid > Follow-up > Online > Walk-in.
- Preempts lower-priority tokens when a higher-priority token arrives.
- Rebalances on cancellations, no-shows, and doctor delays.
- Runs a day simulation on startup with 3 doctors and mixed events.

## Priority Model
- Emergency (highest)
- Paid priority
- Follow-up
- Online booking
- Walk-in (lowest)

## Key Flows
- **Allocation**: Allocate if capacity; preempt if higher priority; otherwise waitlist.
- **Cancellation**: Frees capacity and promotes from waitlist.
- **No-show**: Auto-release after grace period and promote from waitlist.
- **Emergency insertion**: Allows overflow, then rebalance later.
- **Doctor delay**: Shifts all slots for the doctor forward in time.

## API Endpoints
- POST `/tokens/request`
- POST `/tokens/cancel`
- POST `/tokens/emergency`
- POST `/events/no-show`
- POST `/events/doctor-delay`
- GET  `/slots/:doctorId`

## How to Run
```bash
npm install
node index.js
```

The server starts on port `3000`. The simulation runs immediately and prints a final slot-wise allocation summary to the console.

## Notes
This implementation intentionally favors algorithm clarity over production infrastructure. It is deterministic, easy to explain, and suitable for interview discussion.
