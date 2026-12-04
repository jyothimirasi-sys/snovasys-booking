
require('dotenv').config();

const express = require('express');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const app = express();
app.use(express.json());

const pool = new Pool({
    host: process.env.DB_HOST,
    port: process.env.DB_PORT,
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    ssl: process.env.DB_SSL === 'true'
        ? { rejectUnauthorized: false }
        : undefined
});

const JWT_SECRET = process.env.JWT_SECRET;

// Authentication middleware
function authenticate(req, res, next) {
    const header = req.headers.authorization;

    if (!header || !header.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Please log in first' });
    }

    try {
        req.user = jwt.verify(header.substring(7), JWT_SECRET);
        next();
    } catch (err) {
        return res.status(401).json({ error: 'Invalid or expired token' });
    }
}

// Organizer-only middleware
function organizerOnly(req, res, next) {
    if (req.user.role !== 'organizer') {
        return res.status(403).json({ error: 'Organizer access required' });
    }
    next();
}

// Release expired holds for one event.
// Call while holding a lock on that event row.
async function releaseExpiredHolds(client, eventId) {
    const expired = await client.query(
        `UPDATE holds
         SET status = 'released'
         WHERE event_id = $1
           AND status = 'active'
           AND expires_at <= CURRENT_TIMESTAMP
         RETURNING seats`,
        [eventId]
    );

    const seatsToRelease = expired.rows.reduce(
        (total, hold) => total + hold.seats, 0
    );

    if (seatsToRelease > 0) {
        await client.query(
            `UPDATE events
             SET available_seats = LEAST(total_seats,
                 available_seats + $1)
             WHERE id = $2`,
            [seatsToRelease, eventId]
        );
    }
}

// Home
app.get('/', (req, res) => {
    res.send('Snovasys Booking Backend is running!');
});

// Database test
app.get('/db-test', async (req, res) => {
    try {
        await pool.query('SELECT NOW()');
        res.send('Database connected successfully!');
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Register
app.post('/auth/register', async (req, res) => {
    const { name, email, password, organizer_code } = req.body;

    if (!name || !email || !password || password.length < 8) {
        return res.status(400).json({
            error: 'Enter name, email and a password of at least 8 characters'
        });
    }

    try {
        const passwordHash = await bcrypt.hash(password, 12);

        const role =
            process.env.ORGANIZER_CODE &&
            organizer_code === process.env.ORGANIZER_CODE
                ? 'organizer'
                : 'user';

        const result = await pool.query(
            `INSERT INTO users (name, email, password_hash, role)
             VALUES ($1, LOWER($2), $3, $4)
             RETURNING id, name, email, role`,
            [name, email, passwordHash, role]
        );

        res.status(201).json({
            message: 'Registration successful',
            user: result.rows[0]
        });
    } catch (err) {
        if (err.code === '23505') {
            return res.status(409).json({ error: 'Email already registered' });
        }
        res.status(500).json({ error: err.message });
    }
});

// Login
app.post('/auth/login', async (req, res) => {
    const { email, password } = req.body;

    try {
        const result = await pool.query(
            'SELECT * FROM users WHERE email = LOWER($1)',
            [email]
        );

        if (result.rows.length === 0) {
            return res.status(401).json({ error: 'Invalid email or password' });
        }

        const user = result.rows[0];
        const valid = await bcrypt.compare(password, user.password_hash);

        if (!valid) {
            return res.status(401).json({ error: 'Invalid email or password' });
        }

        const token = jwt.sign(
            { id: user.id, role: user.role || 'user' },
            JWT_SECRET,
            { expiresIn: '12h' }
        );

        res.json({
            message: 'Login successful',
            token,
            user: {
                id: user.id,
                name: user.name,
                email: user.email,
                role: user.role || 'user'
            }
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// View events and live availability
app.get('/events', async (req, res) => {
    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        const events = await client.query('SELECT id FROM events ORDER BY id');

        for (const event of events.rows) {
            await client.query(
                'SELECT id FROM events WHERE id = $1 FOR UPDATE',
                [event.id]
            );
            await releaseExpiredHolds(client, event.id);
        }

        const result = await client.query(
            'SELECT * FROM events ORDER BY id'
        );

        await client.query('COMMIT');
        res.json(result.rows);
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

// Create event (organizer only)
app.post('/events', authenticate, organizerOnly, async (req, res) => {
    const { name, total_seats } = req.body;

    if (!name || !Number.isInteger(total_seats) || total_seats <= 0) {
        return res.status(400).json({ error: 'Enter event name and valid seats' });
    }

    try {
        const result = await pool.query(
            `INSERT INTO events (name, total_seats, available_seats)
             VALUES ($1, $2, $2) RETURNING *`,
            [name, total_seats]
        );

        res.status(201).json(result.rows[0]);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Hold seats for 2 minutes
app.post('/events/:id/holds', authenticate, async (req, res) => {
    const eventId = Number(req.params.id);
    const seats = req.body.seats;

    if (!Number.isInteger(eventId) || eventId <= 0 ||
        !Number.isInteger(seats) || seats <= 0) {
        return res.status(400).json({ error: 'Enter valid event ID and seats' });
    }

    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        const eventResult = await client.query(
            'SELECT * FROM events WHERE id = $1 FOR UPDATE',
            [eventId]
        );

        if (eventResult.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Event not found' });
        }

        await releaseExpiredHolds(client, eventId);

        const updated = await client.query(
            `UPDATE events
             SET available_seats = available_seats - $1
             WHERE id = $2 AND available_seats >= $1
             RETURNING available_seats`,
            [seats, eventId]
        );

        if (updated.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: 'Not enough seats available' });
        }

        const hold = await client.query(
            `INSERT INTO holds
             (event_id, user_id, seats, expires_at, status)
             VALUES ($1, $2, $3, CURRENT_TIMESTAMP + INTERVAL '2 minutes', 'active')
             RETURNING *`,
            [eventId, req.user.id, seats]
        );

        await client.query('COMMIT');

        res.status(201).json({
            message: 'Seats held for 2 minutes',
            hold: hold.rows[0],
            available_seats: updated.rows[0].available_seats
        });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

// Confirm a hold. Send a unique Idempotency-Key header.
app.post('/holds/:id/confirm', authenticate, async (req, res) => {
    const holdId = Number(req.params.id);
    const key = req.headers['idempotency-key'];

    if (!Number.isInteger(holdId) || holdId <= 0 || !key) {
        return res.status(400).json({
            error: 'Valid hold ID and Idempotency-Key header are required'
        });
    }

    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        // Lock the hold so simultaneous retries cannot confirm twice.
        const holdResult = await client.query(
            'SELECT * FROM holds WHERE id = $1 FOR UPDATE',
            [holdId]
        );

        if (holdResult.rowCount === 0 ||
            holdResult.rows[0].user_id !== req.user.id) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Hold not found' });
        }

        const hold = holdResult.rows[0];

        // Return the original booking for a repeated request.
        const previous = await client.query(
            `SELECT * FROM bookings
             WHERE user_id = $1 AND idempotency_key = $2`,
            [req.user.id, key]
        );

        if (previous.rowCount > 0) {
            await client.query('COMMIT');
            return res.json({
                message: 'Booking already confirmed',
                booking: previous.rows[0]
            });
        }

        const eventLock = await client.query(
            'SELECT id FROM events WHERE id = $1 FOR UPDATE',
            [hold.event_id]
        );

        if (hold.status !== 'active' ||
            new Date(hold.expires_at) <= new Date()) {
            if (hold.status === 'active') {
                await client.query(
                    `UPDATE holds SET status = 'released' WHERE id = $1`,
                    [holdId]
                );
                await client.query(
                    `UPDATE events
                     SET available_seats = LEAST(total_seats,
                         available_seats + $1)
                     WHERE id = $2`,
                    [hold.seats, hold.event_id]
                );
            }

            await client.query('COMMIT');
            return res.status(410).json({ error: 'Hold expired or was released' });
        }

        if (eventLock.rowCount === 0) {
            throw new Error('Event not found');
        }

        const booking = await client.query(
            `INSERT INTO bookings
             (event_id, seats, user_id, hold_id, idempotency_key, status)
             VALUES ($1, $2, $3, $4, $5, 'confirmed')
             RETURNING *`,
            [hold.event_id, hold.seats, req.user.id, holdId, key]
        );

        await client.query(
            `UPDATE holds SET status = 'confirmed' WHERE id = $1`,
            [holdId]
        );

        await client.query('COMMIT');

        res.status(201).json({
            message: 'Booking confirmed successfully',
            booking: booking.rows[0]
        });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

// Cancel a confirmed booking and release its seats
app.post('/bookings/:id/cancel', authenticate, async (req, res) => {
    const bookingId = Number(req.params.id);
    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        const result = await client.query(
            `SELECT * FROM bookings
             WHERE id = $1 AND user_id = $2 FOR UPDATE`,
            [bookingId, req.user.id]
        );

        if (result.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Booking not found' });
        }

        const booking = result.rows[0];

        if (booking.status === 'cancelled') {
            await client.query('COMMIT');
            return res.json({ message: 'Booking already cancelled' });
        }

        await client.query(
            'SELECT id FROM events WHERE id = $1 FOR UPDATE',
            [booking.event_id]
        );

        await client.query(
            `UPDATE bookings SET status = 'cancelled' WHERE id = $1`,
            [bookingId]
        );

        await client.query(
            `UPDATE holds SET status = 'released' WHERE id = $1`,
            [booking.hold_id]
        );

        await client.query(
            `UPDATE events
             SET available_seats = LEAST(total_seats,
                 available_seats + $1)
             WHERE id = $2`,
            [booking.seats, booking.event_id]
        );

        await client.query('COMMIT');

        res.json({ message: 'Booking cancelled and seats released' });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

// Start server
const PORT = process.env.PORT || 5000;

async function startServer() {
    try {
        if (!JWT_SECRET) {
            throw new Error('JWT_SECRET environment variable is missing');
        }

        await pool.query('SELECT NOW()');

        app.listen(PORT, () => {
            console.log(`Server running on port ${PORT}`);
        });
    } catch (err) {
        console.error('Server startup failed:', err.message);
        process.exit(1);
    }
}

startServer();
