import { withTasalio } from '@tasalio/nextjs';

export default withTasalio({}, { tunnelRoute: '/t', host: process.env.TASALIO_HOST });
