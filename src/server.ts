import http, { type Server } from 'http';
import './config/env'; // Load and validate env vars first
import app from './app';
import { env } from './config/env';
import prisma from './config/prisma';
import {
  startReleaseExpiredSeatHoldsJob,
  stopReleaseExpiredSeatHoldsJob,
} from './jobs/releaseExpiredSeatHolds.job';
import { startBookingCalendarMailJob, stopBookingCalendarMailJob } from './jobs/bookingCalendarMail.job';
import { ensureDemoBookingData } from './modules/booking';
import { closeSeatRealtime, initSeatRealtime } from './realtime';

const PORT = env.PORT;
let activeServer: Server | undefined;
let isShuttingDown = false;

const closeHttpServer = (server?: Server): Promise<void> => {
  if (!server || !server.listening) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
};

const listenForRequests = (): Promise<Server> =>
  new Promise((resolve, reject) => {
    const server = http.createServer(app);
    initSeatRealtime(server);

    const handleError = (error: Error): void => reject(error);

    server.once('error', handleError);
    server.listen({ port: PORT, host: process.env.BIND_HOST }, () => {
      server.off('error', handleError);
      resolve(server);
    });
  });

// ========================
// Graceful Shutdown Handler
// ========================
const gracefulShutdown = async (signal: string): Promise<void> => {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;
  console.log(`\n🛑 Nhận tín hiệu ${signal}. Đang tắt máy chủ...`);

  try {
    await closeSeatRealtime();
    await closeHttpServer(activeServer);
    activeServer = undefined;
    await Promise.all([stopReleaseExpiredSeatHoldsJob(), stopBookingCalendarMailJob()]);
    await prisma.$disconnect();
    console.log('✅ Đã ngắt kết nối Prisma');
    process.exit(0);
  } catch (error) {
    console.error('❌ Lỗi khi tắt máy chủ:', error);
    process.exit(1);
  }
};

process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => void gracefulShutdown('SIGINT'));

// ========================
// Start Server
// ========================
const startServer = async (): Promise<void> => {
  let server: Server | undefined;

  try {
    // Test database connection
    await prisma.$connect();
    console.log('✅ Kết nối cơ sở dữ liệu thành công');

    // Bind the port before running startup jobs that can write to the database.
    // This prevents a second process from seeding data before discovering EADDRINUSE.
    server = await listenForRequests();
    activeServer = server;

    if (env.SEED_DEMO_DATA_ON_START) {
      await ensureDemoBookingData();
    }

    if (env.NODE_ENV !== 'test') {
      startReleaseExpiredSeatHoldsJob();
      startBookingCalendarMailJob();
    }
    console.log('');
    console.log('🎬 ================================================');
    console.log('   Cinema Booking System Backend');
    console.log('🎬 ================================================');
    console.log(`🚀 Máy chủ đang chạy tại: http://localhost:${PORT}`);
    console.log(`📡 API Prefix: ${env.API_PREFIX}`);
    console.log(`🌍 Môi trường: ${env.NODE_ENV}`);
    console.log('');
    console.log('📋 Các endpoint chính:');
    console.log(`   GET  http://localhost:${PORT}${env.API_PREFIX}/health`);
    console.log(`   POST http://localhost:${PORT}${env.API_PREFIX}/auth/register`);
    console.log(`   POST http://localhost:${PORT}${env.API_PREFIX}/auth/login`);
    console.log(`   GET  http://localhost:${PORT}${env.API_PREFIX}/phim`);
    console.log('🎬 ================================================');
  } catch (error) {
    console.error('❌ Không thể khởi động máy chủ:', error);
    await closeHttpServer(server);
    await Promise.all([stopReleaseExpiredSeatHoldsJob(), stopBookingCalendarMailJob()]);
    activeServer = undefined;
    await prisma.$disconnect();
    process.exit(1);
  }
};

startServer();
