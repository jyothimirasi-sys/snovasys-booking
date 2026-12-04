
require('dotenv').config();

const express = require('express');
const { Pool } = require('pg');

const app = express();

app.use(express.json());

// Database connection using Render DATABASE_URL
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: {
        rejectUnauthorized: false
    },
    connectionTimeoutMillis: 10000
});

pool.on('error', (err) => {
    console.error('Unexpected database error:', err);
});

// Home page
app.get('/', (req, res) => {
    res.send('Snovasys Booking Backend is running!');
});

// Database test
app.get('/db-test', async (req, res) => {
    try {
        await pool.query('SELECT NOW()');
        res.send('Database connected successfully!');
    } catch (err) {
        console.error('Database test failed:', err);
        res.status(500).send('Database connection failed');
    }
});

// View all events
app.get('/events', async (req, res) => {
    try {
        const result = await pool.query(
            'SELECT * FROM events ORDER BY id'
        );
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Create a new event
app.post('/events', async (req, res) => {
    const { name, total_seats } = req.body;

    if (!name || !Number.isInteger(total_seats) || total_seats <= 0) {
        return res.status(400).json({
            error: 'Enter event name and positive total seats'
        });
    }

    try {
        const result = await pool.query(
            `INSERT INTO events
            (name, total_seats, available_seats)
            VALUES ($1, $2, $2)
            RETURNING *`,
            [name, total_seats]
        );

        res.status(201).json(result.rows[0]);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Book seats safely
app.post('/events/:id/book', async (req, res) => {
    const eventId = Number(req.params.id);
    const seats = req.body.seats;

    if (
        !Number.isInteger(eventId) ||
        !Number.isInteger(seats) ||
        seats <= 0
    ) {
        return res.status(400).json({
            error: 'Enter a valid event ID and number of seats'
        });
    }

    let client;

    try {
        client = await pool.connect();

        await client.query('BEGIN');

        const result = await client.query(
            `UPDATE events
            SET available_seats = available_seats - $1
            WHERE id = $2 AND available_seats >= $1
            RETURNING id, name, available_seats`,
            [seats, eventId]
        );

        if (result.rowCount === 0) {
            await client.query('ROLLBACK');

            return res.status(409).json({
                error: 'Event not found or not enough seats available'
            });
        }

        const event = result.rows[0];

        const booking = await client.query(
            `INSERT INTO bookings (event_id, seats)
            VALUES ($1, $2)
            RETURNING *`,
            [eventId, seats]
        );

        await client.query('COMMIT');

        res.status(201).json({
            message: 'Booking successful!',
            booking: booking.rows[0],
            event: event
        });

    } catch (err) {
        if (client) {
            await client.query('ROLLBACK').catch(() => {});
        }

        console.error('Booking failed:', err);

        res.status(500).json({ error: err.message });

    } finally {
        if (client) {
            client.release();
        }
    }
});

// Start server
const PORT = process.env.PORT || 5000;

async function startServer() {
    try {
        // Test database connection
        await pool.query('SELECT NOW()');

        console.log('Database connected successfully');

        // Create events table first
        await pool.query(`
            CREATE TABLE IF NOT EXISTS events (
                id SERIAL PRIMARY KEY,
                name VARCHAR(255) NOT NULL,
                total_seats INTEGER NOT NULL CHECK (total_seats > 0),
                available_seats INTEGER NOT NULL
                    CHECK (available_seats >= 0)
            )
        `);

        console.log('Events table ready');

        // Create bookings table
        await pool.query(`
            CREATE TABLE IF NOT EXISTS bookings (
                id SERIAL PRIMARY KEY,
                event_id INTEGER NOT NULL REFERENCES events(id),
                seats INTEGER NOT NULL CHECK (seats > 0),
                booked_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);

        console.log('Bookings table ready');

        app.listen(PORT, () => {
            console.log(`Server running on port ${PORT}`);
        });

    } catch (err) {
        console.error('Database setup failed:', err);
        process.exit(1);
    }
}

startServer();
