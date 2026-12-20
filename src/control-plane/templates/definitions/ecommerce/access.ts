import type { CreateLocalRoleDto } from '../../../../modules/iam/authz/types';

export const STORE_MANAGER_ROLE_NAME = 'Store Manager';
export const SHOPPER_ROLE_NAME = 'Shopper';

export const STORE_MANAGER_PERMISSIONS: string[] = [
  'collection:categories:create',
  'collection:categories:update',
  'collection:categories:delete',
  'collection:products:create',
  'collection:products:update',
  'collection:products:delete',
  'collection:manager_order_insights:list',
  'collection:manager_order_insights:view',
  'collection:manager_catalog_insights:list',
  'collection:manager_catalog_insights:view',
  'collection:orders:list',
  'collection:orders:view',
  'collection:orders:create',
  'collection:orders:update',
  'collection:orders:delete',
  'collection:reviews:update',
  'collection:reviews:delete',
];

export const SHOPPER_PERMISSIONS: string[] = [
  'collection:orders:list:own',
  'collection:orders:view:own',
  'collection:orders:create:own',
  'collection:orders:update:own',
  'collection:reviews:create:own',
  'collection:reviews:update:own',
  'collection:reviews:delete:own',
  'collection:favorites:list:own',
  'collection:favorites:view:own',
  'collection:favorites:create:own',
  'collection:favorites:update:own',
  'collection:favorites:delete:own',
  'collection:cart_items:list:own',
  'collection:cart_items:view:own',
  'collection:cart_items:create:own',
  'collection:cart_items:update:own',
  'collection:cart_items:delete:own',
  'function:upvote-review:invoke',
  'function:generate-tracking-label:invoke',
  'function:grant-loyalty-points:invoke',
];

export const ECOMMERCE_ROLES: CreateLocalRoleDto[] = [
  {
    name: STORE_MANAGER_ROLE_NAME,
    description: 'Full catalog, order management, review moderation, and storefront analytics insights access',
    permissions: STORE_MANAGER_PERMISSIONS,
  },
  {
    name: SHOPPER_ROLE_NAME,
    description: 'Registered customer with self-service orders, shopping cart, favorites, and reviews',
    permissions: SHOPPER_PERMISSIONS,
  },
];

export function getStoreManagerEmail(): string {
  return (process.env.STORE_MANAGER_EMAIL || 'manager@nodestack.dev').trim().toLowerCase();
}

export function getStoreManagerRule(): string {
  return `@request.auth.scopes ?= "collection:products:update"`;
}
