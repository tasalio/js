import { createStart } from '@tanstack/react-start';
import { tasalioFunctionMiddleware, tasalioRequestMiddleware } from '@tasalio/tanstack-start';

export const startInstance = createStart(() => ({ requestMiddleware: [tasalioRequestMiddleware], functionMiddleware: [tasalioFunctionMiddleware] }));
