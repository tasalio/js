import type { NextConfig } from 'next';
import { withTasalio } from '@tasalio/nextjs';

const nextConfig: NextConfig = {};

export default withTasalio(nextConfig, { tunnelRoute: '/t', host: process.env.TASALIO_HOST });
