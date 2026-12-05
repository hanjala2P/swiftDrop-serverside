const express = require('express');
const cors = require('cors');
const dns = require('dns');
const crypto = require('crypto');
require('dotenv').config();

const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const { MongoClient, ServerApiVersion, ObjectId } = require('mongodb');
const { initializeApp, cert } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');

// --- DNS CONFIGURATION ---
dns.setServers(['8.8.8.8', '8.8.4.4']);
dns.setDefaultResultOrder('ipv4first');

// --- FIREBASE ADMIN INIT ---
const serviceAccount = require('./firebase-adminsdk.json');
initializeApp({
    credential: cert(serviceAccount),
});
const auth = getAuth();

// --- APP & MIDDLEWARES ---
const app = express();
const port = process.env.PORT || 5000;

app.use(express.json());
app.use(
    cors({
        origin: [
            'http://localhost:5173',
            'http://localhost:5174',
            'https://swift-drop169.web.app',
        ],
        credentials: true,
    })
);

// --- HELPERS ---
function generateTrackingId() {
    const prefix = 'PRCL';
    const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const random = crypto.randomBytes(3).toString('hex').toUpperCase();
    return `${prefix}-${date}-${random}`;
}

// --- MONGODB CLIENT ---
const uri = process.env.DATABASE_URL;
const client = new MongoClient(uri, {
    serverApi: {
        version: ServerApiVersion.v1,
        strict: true,
        deprecationErrors: true,
    },
});

async function run() {
    try {
        await client.connect();
        console.log('🔥 Successfully connected to MongoDB!');

        const database = client.db('SwiftDrop');
        const parcelCollection = database.collection('parcels');
        const userCollection = database.collection('users');
        const paymentCollection = database.collection('payments');
        const ridersCollection = database.collection('riders');
        const trackingCollection = database.collection('trackings');

        // --- AUTH & ROLE MIDDLEWARES ---
        const verifyFBToken = async (req, res, next) => {
            try {
                const authHeader = req.headers.authorization;
                if (!authHeader || !authHeader.startsWith('Bearer ')) {
                    return res.status(401).send({ message: 'Unauthorized access' });
                }

                const token = authHeader.split(' ')[1];
                const decoded = await auth.verifyIdToken(token);

                req.decodedToken = decoded;
                req.decoded_email = decoded.email;
                next();
            } catch (error) {
                console.error('Firebase Token Error:', error.message);
                return res.status(401).send({ message: 'Invalid or expired token' });
            }
        };

        const verifyAdmin = async (req, res, next) => {
            try {
                const email = req.decoded_email;
                const user = await userCollection.findOne({ email });

                if (!user || user.role !== 'admin') {
                    return res.status(403).send({ message: 'forbidden access' });
                }
                next();
            } catch (error) {
                console.error('Verify Admin Error:', error);
                res.status(500).send({ message: 'Authorization check failed' });
            }
        };

        const logtracking = async (trackingId, status) => {
            if (!trackingId || !status) return null;

            const log = {
                trackingId,
                status,
                details: status.split('-').join(' ').split('_').join(' '),
                createdAt: new Date(),
            };
            return await trackingCollection.insertOne(log);
        };

        // ================= USERS API =================
        app.get('/users/:email/role', async (req, res) => {
            try {
                const email = req.params.email;
                const user = await userCollection.findOne({ email });
                res.send({ role: user?.role || 'user' });
            } catch (error) {
                console.error('Fetch User Role Error:', error);
                res.status(500).send({ error: 'Failed to fetch user role' });
            }
        });

        app.get('/users', verifyFBToken, async (req, res) => {
            try {
                const search = (req.query.search || '').trim();
                const query = {};

                if (search) {
                    query.$or = [
                        { displayName: { $regex: search, $options: 'i' } },
                        { email: { $regex: search, $options: 'i' } },
                    ];
                }

                const result = await userCollection
                    .find(query)
                    .sort({ createdAt: -1 })
                    .limit(5)
                    .toArray();
                res.send(result);
            } catch (error) {
                console.error('Fetch Users Error:', error);
                res.status(500).send({ error: 'Failed to fetch users' });
            }
        });

        app.post('/users', async (req, res) => {
            try {
                const user = req.body;
                const email = user.email;

                if (!email) {
                    return res.status(400).send({ error: 'Email is required' });
                }

                const userExist = await userCollection.findOne({ email });
                if (userExist) {
                    return res.send({ message: 'user exist' });
                }

                const newUser = {
                    ...user,
                    role: user.role || 'user',
                    createdAt: new Date(),
                };

                const result = await userCollection.insertOne(newUser);
                res.send(result);
            } catch (error) {
                console.error('Create User Error:', error);
                res.status(500).send({ error: 'Failed to create user' });
            }
        });

        app.patch('/users/:id/role', verifyFBToken, verifyAdmin, async (req, res) => {
            try {
                const { id } = req.params;
                const { role } = req.body;

                if (!ObjectId.isValid(id)) {
                    return res.status(400).send({ error: 'Invalid User ID format' });
                }

                const result = await userCollection.updateOne(
                    { _id: new ObjectId(id) },
                    { $set: { role } }
                );
                res.send(result);
            } catch (error) {
                console.error('Update User Role Error:', error);
                res.status(500).send({ error: 'Failed to update role' });
            }
        });

        // ================= RIDERS API =================
        app.post('/riders', async (req, res) => {
            try {
                const rider = {
                    ...req.body,
                    status: 'pending',
                    createdAt: new Date(),
                };
                const result = await ridersCollection.insertOne(rider);
                res.send(result);
            } catch (error) {
                console.error('Create Rider Error:', error);
                res.status(500).send({ error: 'Failed to submit rider application' });
            }
        });

        app.get('/riders', async (req, res) => {
            try {
                const { status, district, workStatus, workingStatus } = req.query;
                const query = {};

                if (status) {
                    query.status = status;
                }
                if (district) {
                    query.district = district;
                }

                const activeWorkStatus = workStatus || workingStatus;
                if (activeWorkStatus) {
                    query.workStatus = activeWorkStatus;
                }

                const result = await ridersCollection
                    .find(query)
                    .sort({ _id: -1 })
                    .toArray();
                res.send(result);
            } catch (error) {
                console.error('Fetch Riders Error:', error);
                res.status(500).send({ error: 'Failed to fetch riders' });
            }
        });

        app.patch('/riders/:id', verifyFBToken, verifyAdmin, async (req, res) => {
            try {
                const { id } = req.params;
                const { status, email } = req.body;

                if (!ObjectId.isValid(id)) {
                    return res.status(400).send({ error: 'Invalid Rider ID format' });
                }

                const result = await ridersCollection.updateOne(
                    { _id: new ObjectId(id) },
                    {
                        $set: {
                            status,
                            workStatus: 'available',
                        },
                    }
                );

                if (status === 'approved' && email) {
                    await userCollection.updateOne(
                        { email },
                        { $set: { role: 'rider' } }
                    );
                }

                res.send(result);
            } catch (error) {
                console.error('Update Rider Error:', error);
                res.status(500).send({ error: 'Failed to update rider' });
            }
        });

        // ================= PARCELS API ROUTES =================
        app.get('/parcels', async (req, res) => {
            try {
                const { email, deliveryStatus } = req.query;
                const query = {};

                if (email) {
                    query.$or = [{ senderEmail: email }, { email: email }];
                }
                if (deliveryStatus) {
                    query.deliveryStatus = deliveryStatus;
                }

                const parcels = await parcelCollection
                    .find(query)
                    .sort({ createdAt: -1 })
                    .toArray();
                res.send(parcels);
            } catch (error) {
                console.error('Fetch Parcels Error:', error);
                res.status(500).send({ error: 'Failed to fetch parcels' });
            }
        });

        app.get('/parcels/riders', async (req, res) => {
            try {
                const { riderEmail, deliveryStatus } = req.query;
                const query = {};

                if (riderEmail) {
                    query.riderEmail = riderEmail;
                }

                if (deliveryStatus) {
                    query.deliveryStatus = deliveryStatus;
                }

                const result = await parcelCollection
                    .find(query)
                    .sort({ createdAt: -1 })
                    .toArray();
                res.send(result);
            } catch (error) {
                console.error('Fetch Rider Parcels Error:', error);
                res.status(500).send({ error: 'Failed to fetch rider parcels' });
            }
        });

        app.get('/parcels/:id', async (req, res) => {
            try {
                const { id } = req.params;
                if (!ObjectId.isValid(id)) {
                    return res.status(400).send({ error: 'Invalid Parcel ID format' });
                }

                const result = await parcelCollection.findOne({ _id: new ObjectId(id) });
                if (!result) {
                    return res.status(404).send({ error: 'Parcel not found' });
                }

                res.send(result);
            } catch (error) {
                console.error('Fetch Parcel by ID Error:', error);
                res.status(500).send({ error: 'Failed to fetch parcel' });
            }
        });

        app.post('/parcels', async (req, res) => {
            try {
                const trackingId = generateTrackingId();
                const parcel = {
                    ...req.body,
                    deliveryStatus: req.body.deliveryStatus || 'pending-pickup',
                    trackingId,
                    createdAt: new Date(),
                };

                await logtracking(trackingId, 'parcel_created');
                const result = await parcelCollection.insertOne(parcel);
                res.send({ ...result, trackingId });
            } catch (error) {
                console.error('Insert Parcel Error:', error);
                res.status(500).send({ error: 'Failed to insert parcel' });
            }
        });

        app.delete('/parcels/:id', async (req, res) => {
            try {
                const { id } = req.params;
                if (!ObjectId.isValid(id)) {
                    return res.status(400).send({ error: 'Invalid Parcel ID format' });
                }

                const result = await parcelCollection.deleteOne({ _id: new ObjectId(id) });
                res.send(result);
            } catch (error) {
                console.error('Delete Parcel Error:', error);
                res.status(500).send({ error: 'Failed to delete parcel' });
            }
        });

        app.patch('/parcels/:id/status', async (req, res) => {
            try {
                const { id } = req.params;
                const { deliveryStatus, riderId, trackingId: bodyTrackingId } = req.body;

                if (!ObjectId.isValid(id)) {
                    return res.status(400).send({ error: 'Invalid Parcel ID format' });
                }

                if (!deliveryStatus) {
                    return res.status(400).send({ error: 'deliveryStatus is required' });
                }

                const query = { _id: new ObjectId(id) };
                const existingParcel = await parcelCollection.findOne(query);
                if (!existingParcel) {
                    return res.status(404).send({ error: 'Parcel not found' });
                }

                const updatedDoc = {
                    $set: {
                        deliveryStatus,
                    },
                };

                if (deliveryStatus === 'parcel_delivered' && riderId && ObjectId.isValid(riderId)) {
                    await ridersCollection.updateOne(
                        { _id: new ObjectId(riderId) },
                        { $set: { workStatus: 'available' } }
                    );
                }

                const result = await parcelCollection.updateOne(query, updatedDoc);
                const activeTrackingId = existingParcel.trackingId || bodyTrackingId;

                if (activeTrackingId) {
                    await logtracking(activeTrackingId, deliveryStatus);
                }

                res.send(result);
            } catch (error) {
                console.error('Update Parcel Status Error:', error);
                res.status(500).send({ error: 'Failed to update parcel status' });
            }
        });

        app.patch('/parcels/:id', async (req, res) => {
            try {
                const { id } = req.params;
                const {
                    riderId,
                    riderName,
                    riderEmail,
                    riderPhone,
                    trackingId: bodyTrackingId,
                } = req.body;

                if (!ObjectId.isValid(id)) {
                    return res.status(400).send({ error: 'Invalid Parcel ID format' });
                }

                if (!riderId || !ObjectId.isValid(riderId)) {
                    return res.status(400).send({ error: 'Valid Rider ID is required' });
                }

                const parcelQuery = { _id: new ObjectId(id) };
                const existingParcel = await parcelCollection.findOne(parcelQuery);
                if (!existingParcel) {
                    return res.status(404).send({ error: 'Parcel not found' });
                }

                const updatedDoc = {
                    $set: {
                        deliveryStatus: 'rider_assigned',
                        riderId,
                        riderEmail: riderEmail || '',
                        riderName: riderName || '',
                        riderPhone: riderPhone || '',
                    },
                };

                const parcelUpdateResult = await parcelCollection.updateOne(parcelQuery, updatedDoc);

                const activeTrackingId = existingParcel.trackingId || bodyTrackingId;
                if (activeTrackingId) {
                    await logtracking(activeTrackingId, 'rider_assigned');
                }

                const riderResult = await ridersCollection.updateOne(
                    { _id: new ObjectId(riderId) },
                    { $set: { workStatus: 'in_delivery' } }
                );

                res.send({
                    modifiedCount: parcelUpdateResult.modifiedCount,
                    riderModifiedCount: riderResult.modifiedCount,
                });
            } catch (error) {
                console.error('Assign Rider Error:', error);
                res.status(500).send({ error: 'Failed to assign rider' });
            }
        });

        // ================= PAYMENT CHECKOUT SESSION API =================
        app.post('/create-checkout-session', verifyFBToken, async (req, res) => {
            try {
                const paymentInfo = req.body;
                const rawCost = Number(paymentInfo.cost);

                if (!Number.isFinite(rawCost) || rawCost <= 0) {
                    return res.status(400).send({ error: 'Invalid payment amount' });
                }

                // Stripe Checkout Session total requires converting to at least ~$0.50 USD
                const minimumBdtForStripe = 100;
                const chargeableBdt = Math.max(rawCost, minimumBdtForStripe);
                const unitAmount = Math.round(chargeableBdt * 100);

                const session = await stripe.checkout.sessions.create({
                    line_items: [
                        {
                            price_data: {
                                currency: 'bdt',
                                unit_amount: unitAmount,
                                product_data: {
                                    name: paymentInfo.parcelName || 'Parcel Delivery',
                                },
                            },
                            quantity: 1,
                        },
                    ],
                    mode: 'payment',
                    metadata: {
                        parcelId: paymentInfo.parcelId,
                        trackingId: paymentInfo.trackingId || '',
                        parcelName: paymentInfo.parcelName || 'Parcel Delivery',
                        originalCost: String(rawCost),
                    },
                    customer_email: paymentInfo.senderEmail || req.decoded_email,
                    success_url: `${process.env.SITE_DOMAIN}/dashboard/payment-success?session_id={CHECKOUT_SESSION_ID}`,
                    cancel_url: `${process.env.SITE_DOMAIN}/dashboard/payment-cancelled`,
                });

                res.send({ url: session.url });
            } catch (error) {
                console.error('Stripe Checkout Error:', error);
                res.status(500).send({ error: error.message });
            }
        });

        // ================= PAYMENT SUCCESS API ROUTE =================
        app.patch('/payment-success', verifyFBToken, async (req, res) => {
            try {
                const sessionId = req.query.session_id;

                if (!sessionId || sessionId === '{CHECKOUT_SESSION_ID}') {
                    return res.status(400).send({ error: 'Valid Session ID is required' });
                }

                const session = await stripe.checkout.sessions.retrieve(sessionId);

                if (session.payment_status !== 'paid') {
                    return res.send({ success: false, message: 'Payment not completed' });
                }

                const transactionId =
                    typeof session.payment_intent === 'string'
                        ? session.payment_intent
                        : session.payment_intent?.id || session.id;

                const paymentExist = await paymentCollection.findOne({
                    $or: [{ transectionId: transactionId }, { sessionId: session.id }],
                });

                if (paymentExist) {
                    return res.send({
                        success: true,
                        message: 'Payment already exist',
                        transectionId: paymentExist.transectionId || transactionId,
                        trackingId: paymentExist.trackingId,
                    });
                }

                const parcelId = session.metadata?.parcelId;
                if (!parcelId || !ObjectId.isValid(parcelId)) {
                    return res
                        .status(400)
                        .send({ error: 'Invalid or missing parcel ID in session metadata' });
                }

                const parcelQuery = { _id: new ObjectId(parcelId) };
                const existingParcel = await parcelCollection.findOne(parcelQuery);

                if (existingParcel && existingParcel.paymentStatus === 'paid') {
                    return res.send({
                        success: true,
                        message: 'Payment already processed',
                        trackingId: existingParcel.trackingId,
                    });
                }

                const trackingId =
                    session.metadata?.trackingId || existingParcel?.trackingId || null;

                const result = await parcelCollection.updateOne(parcelQuery, {
                    $set: {
                        paymentStatus: 'paid',
                        deliveryStatus: 'parcel_paid',
                    },
                });

                const originalCost = Number(session.metadata?.originalCost);
                const finalAmount =
                    Number.isFinite(originalCost) && originalCost > 0
                        ? originalCost
                        : (session.amount_total || 0) / 100;

                const payment = {
                    sessionId: session.id,
                    amount: finalAmount,
                    chargedAmount: (session.amount_total || 0) / 100,
                    currency: session.currency,
                    customerEmail: session.customer_email || req.decoded_email,
                    parcelId,
                    parcelName: session.metadata?.parcelName,
                    transectionId: transactionId,
                    paymentStatus: session.payment_status,
                    trackingId,
                    paidAt: new Date(),
                };

                const resultPayment = await paymentCollection.insertOne(payment);

                if (trackingId) {
                    await logtracking(trackingId, 'parcel_paid');
                }

                return res.send({
                    success: true,
                    modifyParcel: result,
                    paymentInfo: resultPayment,
                    trackingId,
                    transectionId: transactionId,
                });
            } catch (error) {
                console.error('Payment Success Error:', error);
                res.status(500).send({ error: error.message });
            }
        });

        // ================= TRACKINGS API =================
        app.get('/trackings/:trackingId/logs', async (req, res) => {
            try {
                const trackingId = req.params.trackingId;
                const result = await trackingCollection
                    .find({ trackingId })
                    .sort({ createdAt: 1 })
                    .toArray();
                res.send(result);
            } catch (error) {
                console.error('Fetch Tracking Logs Error:', error);
                res.status(500).send({ error: 'Failed to fetch tracking logs' });
            }
        });

        // ================= PAYMENT HISTORY API =================
        app.get('/payments', verifyFBToken, async (req, res) => {
            try {
                const email = req.query.email;

                if (!email) {
                    return res.status(400).send({ message: 'Email query parameter is required' });
                }

                if (email !== req.decoded_email) {
                    return res.status(403).send({ message: 'forbidden access' });
                }

                const result = await paymentCollection
                    .find({ customerEmail: email })
                    .sort({ paidAt: -1 })
                    .toArray();
                res.send(result);
            } catch (error) {
                console.error('Fetch Payments Error:', error);
                res.status(500).send({ error: 'Failed to fetch payments' });
            }
        });
    } catch (err) {
        console.error('❌ MongoDB Connection Failed:', err);
    }
}

run().catch(console.dir);

app.get('/', (req, res) => {
    res.send('SwiftDrop server is running smoothly!');
});

app.listen(port, () => {
    console.log(`🚀 Server is listening on port ${port}`);
});