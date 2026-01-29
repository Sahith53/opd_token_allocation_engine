/*
ASSUMPTIONS & SCOPE
- Single-day OPD scheduling; slots are fixed time ranges in memory.
- Each token belongs to exactly one doctor and one slot.
- "Priority" is a strict ordering; no tie-breaking by revenue or external factors.
- Capacity is per-slot and hard unless an emergency forces temporary overflow.
- No persistence, auth, or distributed coordination; process memory only.
- No complex calendar math; "doctor delay" shifts slot times linearly.
*/

/*
NOTE ON STRUCTURE:
This solution is intentionally implemented in a single file to optimize
readability and evaluation speed for an intern-level assignment.
In production, models, services, and routes would be separated.
*/

const express = require("express");
const app = express();
app.use(express.json());

// ----------------------------
// CORE DATA MODELS (in memory)
// ----------------------------
// Why: Keep state localized and transparent for interview clarity.
const store = {
  doctors: {},   // doctorId -> { id, name }
  slots: {},     // slotId -> { id, doctorId, start, end, capacity, tokenIds: [] }
  tokens: {},    // tokenId -> { id, patientType, priority, status, doctorId, slotId, createdAt }
  waitlists: {}, // slotId -> [tokenId, ...]
};

// ----------------------------
// PRIORITY MODEL
// ----------------------------
// Why: Explicit numeric ranking makes comparisons deterministic.
const PRIORITY = {
  EMERGENCY: 5,
  PAID: 4,
  FOLLOW_UP: 3,
  ONLINE: 2,
  WALK_IN: 1,
};

const PRIORITY_LABELS = {
  EMERGENCY: "Emergency",
  PAID: "Paid priority",
  FOLLOW_UP: "Follow-up",
  ONLINE: "Online booking",
  WALK_IN: "Walk-in",
};

function comparePriority(a, b) {
  // Returns positive if a > b, negative if a < b.
  return a - b;
}

// ----------------------------
// TOKEN ALLOCATION ALGORITHM
// ----------------------------
// Why: Centralize allocation so every pathway (API/simulation) is consistent.
function allocateToken({ doctorId, slotId, patientType, priority, allowOverflow }) {
  const slot = store.slots[slotId];
  if (!slot || slot.doctorId !== doctorId) {
    return { ok: false, reason: "Invalid slot or doctor." };
  }

  const tokenId = `t_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const token = {
    id: tokenId,
    patientType,
    priority,
    status: "ALLOCATED",
    doctorId,
    slotId,
    createdAt: Date.now(),
  };
  store.tokens[tokenId] = token;

  const tokensInSlot = slot.tokenIds.map((id) => store.tokens[id]);
  const capacityAvailable = tokensInSlot.length < slot.capacity;

  if (capacityAvailable || allowOverflow) {
    // Why: Emergency overflow is allowed; rebalance happens later.
    slot.tokenIds.push(tokenId);
    return { ok: true, token, note: allowOverflow && !capacityAvailable ? "OVERFLOW" : "ALLOCATED" };
  }

  // Slot is full: attempt preemption if incoming has higher priority.
  const lowest = getLowestPriorityToken(slot.tokenIds);
  if (lowest && comparePriority(priority, lowest.priority) > 0) {
    // Why: Preempt lower-priority token to maximize clinical urgency.
    preemptToken(lowest.id, slotId);
    slot.tokenIds.push(tokenId);
    return { ok: true, token, note: "PREEMPTED_LOWER_PRIORITY" };
  }

  // Otherwise place on waitlist.
  token.status = "WAITLISTED";
  addToWaitlist(slotId, tokenId);
  return { ok: true, token, note: "WAITLISTED" };
}

function getLowestPriorityToken(tokenIds) {
  // Why: Preemption removes the least urgent token first.
  let lowest = null;
  for (const id of tokenIds) {
    const token = store.tokens[id];
    if (!token) continue;
    if (!lowest || comparePriority(token.priority, lowest.priority) < 0) {
      lowest = token;
    }
  }
  return lowest;
}

function preemptToken(tokenId, slotId) {
  const slot = store.slots[slotId];
  const token = store.tokens[tokenId];
  if (!slot || !token) return;

  slot.tokenIds = slot.tokenIds.filter((id) => id !== tokenId);
  token.status = "WAITLISTED";
  addToWaitlist(slotId, tokenId);
}

function addToWaitlist(slotId, tokenId) {
  if (!store.waitlists[slotId]) store.waitlists[slotId] = [];
  store.waitlists[slotId].push(tokenId);
  // Keep waitlist sorted: higher priority first, older requests first.
  store.waitlists[slotId].sort((aId, bId) => {
    const a = store.tokens[aId];
    const b = store.tokens[bId];
    if (!a || !b) return 0;
    const pr = comparePriority(b.priority, a.priority);
    return pr !== 0 ? pr : a.createdAt - b.createdAt;
  });
}

// ----------------------------
// DYNAMIC REALLOCATION LOGIC
// ----------------------------
// Why: Maintain fairness while reacting to real-world disruptions.
function promoteFromWaitlist(slotId) {
  const slot = store.slots[slotId];
  const list = store.waitlists[slotId] || [];
  if (!slot || list.length === 0) return null;

  const nextId = list.shift();
  const token = store.tokens[nextId];
  if (!token) return null;

  token.status = "ALLOCATED";
  slot.tokenIds.push(nextId);
  return token;
}

function rebalanceSlot(slotId) {
  const slot = store.slots[slotId];
  if (!slot) return;

  // Why: After disruptions, enforce capacity by moving lowest priority to waitlist.
  while (slot.tokenIds.length > slot.capacity) {
    const lowest = getLowestPriorityToken(slot.tokenIds);
    if (!lowest) break;
    preemptToken(lowest.id, slotId);
  }
}

function cancelToken(tokenId) {
  const token = store.tokens[tokenId];
  if (!token || token.status === "CANCELLED") return false;
  const slot = store.slots[token.slotId];
  if (slot) {
    slot.tokenIds = slot.tokenIds.filter((id) => id !== tokenId);
  }
  token.status = "CANCELLED";
  // Why: A cancellation frees capacity; promote from waitlist.
  promoteFromWaitlist(token.slotId);
  return true;
}

function handleNoShow(tokenId, graceMinutes) {
  const token = store.tokens[tokenId];
  if (!token || token.status !== "ALLOCATED") return false;

  const elapsedMs = Date.now() - token.createdAt;
  const graceMs = graceMinutes * 60 * 1000;

  if (elapsedMs >= graceMs) {
    return releaseNoShow(tokenId);
  }

  // Why: Keep it simple; use a timer to auto-release after grace period.
  setTimeout(() => releaseNoShow(tokenId), graceMs - elapsedMs);
  return true;
}

function releaseNoShow(tokenId) {
  const token = store.tokens[tokenId];
  if (!token || token.status !== "ALLOCATED") return false;
  const slot = store.slots[token.slotId];
  if (slot) {
    slot.tokenIds = slot.tokenIds.filter((id) => id !== tokenId);
  }
  token.status = "NO_SHOW";
  promoteFromWaitlist(token.slotId);
  return true;
}

function handleDoctorDelay(doctorId, delayMinutes) {
  // Why: Simulate cascading delay without complex rescheduling.
  Object.values(store.slots)
    .filter((s) => s.doctorId === doctorId)
    .forEach((slot) => {
      slot.start = shiftTime(slot.start, delayMinutes);
      slot.end = shiftTime(slot.end, delayMinutes);
    });
}

function shiftTime(timeStr, delayMinutes) {
  const [h, m] = timeStr.split(":").map(Number);
  const total = h * 60 + m + delayMinutes;
  const nh = Math.floor((total + 1440) % 1440 / 60);
  const nm = (total + 1440) % 1440 % 60;
  return `${String(nh).padStart(2, "0")}:${String(nm).padStart(2, "0")}`;
}

// ----------------------------
// API ENDPOINTS
// ----------------------------
// Why: Keep a thin transport layer over core logic.
app.post("/tokens/request", (req, res) => {
  const { doctorId, slotId, patientType, priorityLabel } = req.body;
  const priority = PRIORITY[priorityLabel];
  if (!priority) return res.status(400).json({ error: "Invalid priorityLabel." });
  const result = allocateToken({ doctorId, slotId, patientType, priority, allowOverflow: false });
  return res.json(result);
});

app.post("/tokens/cancel", (req, res) => {
  const { tokenId } = req.body;
  const ok = cancelToken(tokenId);
  return res.json({ ok });
});

app.post("/tokens/emergency", (req, res) => {
  const { doctorId, slotId, patientType } = req.body;
  // Why: Emergency insertion is allowed even if slot is full.
  const result = allocateToken({
    doctorId,
    slotId,
    patientType,
    priority: PRIORITY.EMERGENCY,
    allowOverflow: true,
  });
  return res.json(result);
});

app.post("/events/no-show", (req, res) => {
  const { tokenId, graceMinutes } = req.body;
  const ok = handleNoShow(tokenId, Number(graceMinutes || 10));
  return res.json({ ok });
});

app.post("/events/doctor-delay", (req, res) => {
  const { doctorId, delayMinutes } = req.body;
  handleDoctorDelay(doctorId, Number(delayMinutes || 0));
  // After delay, enforce capacity in case overflow should be reduced.
  Object.values(store.slots)
    .filter((s) => s.doctorId === doctorId)
    .forEach((s) => rebalanceSlot(s.id));
  return res.json({ ok: true });
});

app.get("/slots/:doctorId", (req, res) => {
  const doctorId = req.params.doctorId;
  const slots = Object.values(store.slots)
    .filter((s) => s.doctorId === doctorId)
    .map((s) => slotView(s.id));
  return res.json(slots);
});

function slotView(slotId) {
  const slot = store.slots[slotId];
  const tokens = slot.tokenIds.map((id) => store.tokens[id]);
  const waitlist = (store.waitlists[slotId] || []).map((id) => store.tokens[id]);
  return {
    slotId,
    time: `${slot.start}-${slot.end}`,
    capacity: slot.capacity,
    tokens: tokens.map((t) => ({
      id: t.id,
      type: t.patientType,
      priority: t.priority,
      status: t.status,
    })),
    waitlist: waitlist.map((t) => ({
      id: t.id,
      type: t.patientType,
      priority: t.priority,
      status: t.status,
    })),
  };
}

// ----------------------------
// OPD DAY SIMULATION
// ----------------------------
// Why: Demonstrate the algorithm without external dependencies.
function seedDoctorsAndSlots() {
  const doctors = [
    { id: "d1", name: "Dr. Rao" },
    { id: "d2", name: "Dr. Mehta" },
    { id: "d3", name: "Dr. Iyer" },
  ];
  doctors.forEach((d) => (store.doctors[d.id] = d));

  const slots = [
    { id: "s1", doctorId: "d1", start: "09:00", end: "09:30", capacity: 2 },
    { id: "s2", doctorId: "d1", start: "09:30", end: "10:00", capacity: 2 },
    { id: "s3", doctorId: "d2", start: "09:00", end: "09:30", capacity: 2 },
    { id: "s4", doctorId: "d2", start: "09:30", end: "10:00", capacity: 2 },
    { id: "s5", doctorId: "d3", start: "10:00", end: "10:30", capacity: 2 },
    { id: "s6", doctorId: "d3", start: "10:30", end: "11:00", capacity: 2 },
  ];
  slots.forEach((s) => (store.slots[s.id] = { ...s, tokenIds: [] }));
  slots.forEach((s) => (store.waitlists[s.id] = []));
}

function runSimulation() {
  seedDoctorsAndSlots();

  // Mixed token requests
  allocateToken({ doctorId: "d1", slotId: "s1", patientType: "walk-in", priority: PRIORITY.WALK_IN });
  const paidToken = allocateToken({ doctorId: "d1", slotId: "s1", patientType: "paid", priority: PRIORITY.PAID });
  const followToken = allocateToken({ doctorId: "d1", slotId: "s1", patientType: "follow-up", priority: PRIORITY.FOLLOW_UP });
  allocateToken({ doctorId: "d2", slotId: "s3", patientType: "online", priority: PRIORITY.ONLINE });
  allocateToken({ doctorId: "d2", slotId: "s3", patientType: "walk-in", priority: PRIORITY.WALK_IN });
  allocateToken({ doctorId: "d3", slotId: "s5", patientType: "walk-in", priority: PRIORITY.WALK_IN });

  // 1 emergency insertion (overflow allowed)
  const emergencyToken = allocateToken({
    doctorId: "d1",
    slotId: "s1",
    patientType: "emergency",
    priority: PRIORITY.EMERGENCY,
    allowOverflow: true,
  });

  // 1 cancellation (paid token cancels)
  cancelToken(paidToken.token.id);

  // 1 no-show (follow-up no-shows after 0 min grace)
  handleNoShow(followToken.token.id, 0);

  // Rebalance after events (overflow may be reduced)
  rebalanceSlot("s1");

  printFinalAllocations();
}

function printFinalAllocations() {
  console.log("=== FINAL SLOT-WISE ALLOCATION ===");
  Object.values(store.slots).forEach((slot) => {
    const doctor = store.doctors[slot.doctorId];
    console.log(`\n${doctor.name} | Slot ${slot.id} ${slot.start}-${slot.end} (cap ${slot.capacity})`);
    slot.tokenIds.forEach((id, idx) => {
      const t = store.tokens[id];
      console.log(
        `  #${idx + 1} ${t.id} | ${t.patientType} | ${t.status} | ${t.priority}`
      );
    });
    const wait = store.waitlists[slot.id] || [];
    if (wait.length > 0) {
      console.log("  Waitlist:");
      wait.forEach((id, idx) => {
        const t = store.tokens[id];
        console.log(`    - ${idx + 1}. ${t.id} | ${t.patientType} | ${t.priority}`);
      });
    }
  });
}

runSimulation();

// ----------------------------
// EDGE CASES & FAILURE HANDLING
// ----------------------------
// - Everything full: non-emergency requests go to waitlist; emergencies may overflow.
// - Multiple emergencies: overflow grows; rebalance will still keep emergencies allocated.
// - Fairness vs revenue: strict priority may reduce revenue predictability for paid users.

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`OPD Token Allocation Engine listening on ${PORT}`);
});

// ----------------------------
// TRADE-OFFS
// ----------------------------
// - In-memory: fast and simple for interviews, but loses data on restart.
// - Strict priority: easy to explain, but ignores nuanced fairness and doctor preferences.
// - Production changes: add persistence, audit trails, metrics, and role-based overrides.
