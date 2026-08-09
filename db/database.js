const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const DB_PATH = path.join(__dirname, '..', 'data', 'safetravel.db');

// Ensure data directory exists
const dataDir = path.dirname(DB_PATH);
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const db = new Database(DB_PATH);

// Enable WAL mode for better concurrency
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// ─── Schema ───────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    phone TEXT,
    email TEXT,
    blood_group TEXT,
    medical_info TEXT,
    photo BLOB,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS emergency_contacts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    email TEXT,
    relationship TEXT,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS trips (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    origin_lat REAL,
    origin_lng REAL,
    origin_name TEXT,
    dest_lat REAL,
    dest_lng REAL,
    dest_name TEXT,
    driver_name TEXT,
    driver_photo BLOB,
    vehicle_photo BLOB,
    vehicle_number TEXT,
    checkin_interval INTEGER DEFAULT 600000,
    miss_timeout INTEGER DEFAULT 60000,
    route_geojson TEXT,
    tracking_token TEXT UNIQUE,
    status TEXT DEFAULT 'setup',
    last_heartbeat DATETIME,
    last_lat REAL,
    last_lng REAL,
    started_at DATETIME,
    ended_at DATETIME,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS locations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    trip_id TEXT NOT NULL,
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    accuracy REAL,
    speed REAL,
    heading REAL,
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (trip_id) REFERENCES trips(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS emergency_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    trip_id TEXT,
    user_id TEXT,
    trigger_type TEXT,
    report_json TEXT,
    tracking_url TEXT,
    notified_contacts TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_locations_trip ON locations(trip_id);
  CREATE INDEX IF NOT EXISTS idx_trips_status ON trips(status);
  CREATE INDEX IF NOT EXISTS idx_trips_token ON trips(tracking_token);
  CREATE INDEX IF NOT EXISTS idx_emergency_contacts_user ON emergency_contacts(user_id);
`);

// ─── TTL Purge: Delete completed trip data older than 24 hours ─────
function purgeExpiredData() {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  
  const expiredTrips = db.prepare(`
    SELECT id FROM trips 
    WHERE status = 'completed' AND ended_at < ?
  `).all(cutoff);

  if (expiredTrips.length > 0) {
    const tripIds = expiredTrips.map(t => t.id);
    const placeholders = tripIds.map(() => '?').join(',');
    
    db.prepare(`DELETE FROM locations WHERE trip_id IN (${placeholders})`).run(...tripIds);
    
    // Nullify sensitive data but keep anonymized record
    db.prepare(`
      UPDATE trips SET 
        driver_name = NULL, driver_photo = NULL, 
        vehicle_photo = NULL, vehicle_number = NULL,
        route_geojson = NULL
      WHERE id IN (${placeholders})
    `).run(...tripIds);
    
    console.log(`[TTL] Purged data for ${tripIds.length} expired trips`);
  }
}

// Run purge every hour
setInterval(purgeExpiredData, 60 * 60 * 1000);

// ─── Prepared Statements ──────────────────────────────────────
const stmts = {
  // Users
  upsertUser: db.prepare(`
    INSERT INTO users (id, name, phone, email, blood_group, medical_info, photo)
    VALUES (@id, @name, @phone, @email, @blood_group, @medical_info, @photo)
    ON CONFLICT(id) DO UPDATE SET
      name = @name, phone = @phone, email = @email,
      blood_group = @blood_group, medical_info = @medical_info,
      photo = @photo, updated_at = CURRENT_TIMESTAMP
  `),
  getUser: db.prepare('SELECT * FROM users WHERE id = ?'),
  
  // Emergency contacts
  deleteUserContacts: db.prepare('DELETE FROM emergency_contacts WHERE user_id = ?'),
  insertContact: db.prepare(`
    INSERT INTO emergency_contacts (user_id, name, phone, email, relationship)
    VALUES (@user_id, @name, @phone, @email, @relationship)
  `),
  getUserContacts: db.prepare('SELECT * FROM emergency_contacts WHERE user_id = ?'),
  
  // Trips
  insertTrip: db.prepare(`
    INSERT INTO trips (id, user_id, origin_lat, origin_lng, origin_name, dest_lat, dest_lng, dest_name,
      driver_name, driver_photo, vehicle_photo, vehicle_number, checkin_interval, miss_timeout,
      route_geojson, tracking_token, status, last_heartbeat, last_lat, last_lng, started_at)
    VALUES (@id, @user_id, @origin_lat, @origin_lng, @origin_name, @dest_lat, @dest_lng, @dest_name,
      @driver_name, @driver_photo, @vehicle_photo, @vehicle_number, @checkin_interval, @miss_timeout,
      @route_geojson, @tracking_token, @status, @last_heartbeat, @last_lat, @last_lng, @started_at)
  `),
  getTrip: db.prepare('SELECT * FROM trips WHERE id = ?'),
  getTripByToken: db.prepare('SELECT * FROM trips WHERE tracking_token = ?'),
  getActiveTrips: db.prepare("SELECT * FROM trips WHERE status = 'active'"),
  updateTripHeartbeat: db.prepare(`
    UPDATE trips SET last_heartbeat = ?, last_lat = ?, last_lng = ? WHERE id = ?
  `),
  updateTripStatus: db.prepare('UPDATE trips SET status = ?, ended_at = CURRENT_TIMESTAMP WHERE id = ?'),
  updateTripCheckin: db.prepare('UPDATE trips SET last_heartbeat = ? WHERE id = ?'),
  
  // Locations
  insertLocation: db.prepare(`
    INSERT INTO locations (trip_id, lat, lng, accuracy, speed, heading)
    VALUES (@trip_id, @lat, @lng, @accuracy, @speed, @heading)
  `),
  getRecentLocations: db.prepare(`
    SELECT * FROM locations WHERE trip_id = ? ORDER BY timestamp DESC LIMIT ?
  `),
  getLastLocation: db.prepare(`
    SELECT * FROM locations WHERE trip_id = ? ORDER BY timestamp DESC LIMIT 1
  `),
  
  // Emergency logs
  insertEmergencyLog: db.prepare(`
    INSERT INTO emergency_logs (trip_id, user_id, trigger_type, report_json, tracking_url, notified_contacts)
    VALUES (@trip_id, @user_id, @trigger_type, @report_json, @tracking_url, @notified_contacts)
  `)
};

module.exports = { db, stmts, purgeExpiredData };
