import { TemplateDefinition } from '../types';
import { ResourceAccessSeed } from '../../../modules/iam/authz/types';
import {
  ECOMMERCE_ROLES,
  SHOPPER_PERMISSIONS,
  SHOPPER_ROLE_NAME,
  STORE_MANAGER_PERMISSIONS,
  STORE_MANAGER_ROLE_NAME,
  getStoreManagerEmail,
  getStoreManagerRule,
} from './ecommerce/access';
import {
  SEEDED_PRODUCT_VARIANTS,
  SeedVariantOptionGroup,
  SeedProductVariant,
} from './ecommerce/variants';
import { categoriesCollection } from './ecommerce/categories';
import { productsCollection } from './ecommerce/products';
import { ordersCollection } from './ecommerce/orders';
import { reviewsCollection } from './ecommerce/reviews';
import { favoritesCollection, cartItemsCollection } from './ecommerce/userCollections';
import { productSocialProofView } from './ecommerce/views/productSocialProof';
import { managerOrderInsightsView } from './ecommerce/views/managerOrderInsights';
import { managerCatalogInsightsView } from './ecommerce/views/managerCatalogInsights';
import { calculateDiscountFunction } from './ecommerce/functions/calculateDiscount';
import { validateOrderFunction } from './ecommerce/functions/validateOrder';
import { updateInventoryFunction } from './ecommerce/functions/updateInventory';
import {
  generateTrackingLabelFunction,
  grantLoyaltyPointsFunction,
  sendOrderNotificationFunction,
} from './ecommerce/functions/fulfillmentHelpers';
import { upvoteReviewFunction } from './ecommerce/functions/engagementFunctions';
import { ecommerceFlows } from './ecommerce/flows';

export {
  ECOMMERCE_ROLES,
  SHOPPER_PERMISSIONS,
  SHOPPER_ROLE_NAME,
  STORE_MANAGER_PERMISSIONS,
  STORE_MANAGER_ROLE_NAME,
  getStoreManagerEmail,
  getStoreManagerRule,
  SEEDED_PRODUCT_VARIANTS,
  SeedVariantOptionGroup,
  SeedProductVariant,
};

export const ecommerceTemplate: TemplateDefinition = {
  id: 'ecommerce',
  name: 'E-Commerce',
  tagline: 'Instant storefront with products, categories, orders, reviews, favorites & cart',
  description:
    'Full-featured retail schema pre-seeded with 20 realistic products, custom generated SVG product images, relational categories, customer orders, verified reviews, user favorites, and shopping cart.',
  icon: '🛒',
  badge: '20 Items & Images',
  aliases: ['ecommerce', 'e-commerce', 'shop', 'store'],
  stats: {
    collections: 9,
    records: 48,
    images: 25,
    functions: 6,
    flows: 2,
  },
  collections: [
    categoriesCollection,
    productsCollection,
    ordersCollection,
    reviewsCollection,
    favoritesCollection,
    cartItemsCollection,
    productSocialProofView,
    managerOrderInsightsView,
    managerCatalogInsightsView,
  ],
  functions: [
    calculateDiscountFunction,
    validateOrderFunction,
    updateInventoryFunction,
    generateTrackingLabelFunction,
    grantLoyaltyPointsFunction,
    sendOrderNotificationFunction,
    upvoteReviewFunction,
  ],
  flows: ecommerceFlows,
  roles: ECOMMERCE_ROLES,
  get access(): ResourceAccessSeed[] {
    return [
      {
        resourceType: 'collection',
        resourceName: 'categories',
        enabled: true,
        rules: [
          { id: 'ecom_categories_read', subject: 'public', actions: ['list', 'view'], rowScope: 'all' },
          { id: 'ecom_categories_manager', subject: 'permissioned', actions: ['create', 'update', 'delete'], rowScope: 'all' },
        ],
      },
      {
        resourceType: 'collection',
        resourceName: 'products',
        enabled: true,
        rules: [
          { id: 'ecom_products_read', subject: 'public', actions: ['list', 'view'], rowScope: 'all' },
          { id: 'ecom_products_manager', subject: 'permissioned', actions: ['create', 'update', 'delete'], rowScope: 'all' },
        ],
      },
      {
        resourceType: 'collection',
        resourceName: 'product_social_proof',
        enabled: true,
        rules: [
          { id: 'ecom_social_proof_read', subject: 'public', actions: ['list', 'view'], rowScope: 'all' },
        ],
      },
      {
        resourceType: 'collection',
        resourceName: 'manager_order_insights',
        enabled: true,
        rules: [
          { id: 'ecom_manager_order_insights', subject: 'permissioned', actions: ['list', 'view'], rowScope: 'all' },
        ],
      },
      {
        resourceType: 'collection',
        resourceName: 'manager_catalog_insights',
        enabled: true,
        rules: [
          { id: 'ecom_manager_catalog_insights', subject: 'permissioned', actions: ['list', 'view'], rowScope: 'all' },
        ],
      },
      {
        resourceType: 'collection',
        resourceName: 'orders',
        enabled: true,
        rules: [
          { id: 'ecom_orders_owner', subject: 'authenticated', actions: ['list', 'view', 'create', 'update'], rowScope: 'filtered', condition: 'user = @request.auth.id' },
          { id: 'ecom_orders_manager', subject: 'permissioned', actions: ['list', 'view', 'create', 'update', 'delete'], rowScope: 'all' },
        ],
      },
      {
        resourceType: 'collection',
        resourceName: 'reviews',
        enabled: true,
        rules: [
          { id: 'ecom_reviews_read', subject: 'public', actions: ['list', 'view'], rowScope: 'all' },
          { id: 'ecom_reviews_owner', subject: 'authenticated', actions: ['create', 'update', 'delete'], rowScope: 'filtered', condition: 'user = @request.auth.id' },
          { id: 'ecom_reviews_manager', subject: 'permissioned', actions: ['update', 'delete'], rowScope: 'all' },
        ],
      },
      {
        resourceType: 'collection',
        resourceName: 'favorites',
        enabled: true,
        rules: [
          { id: 'ecom_favorites_owner', subject: 'authenticated', actions: ['list', 'view', 'create', 'update', 'delete'], rowScope: 'filtered', condition: 'user = @request.auth.id' },
        ],
      },
      {
        resourceType: 'collection',
        resourceName: 'cart_items',
        enabled: true,
        rules: [
          { id: 'ecom_cart_owner', subject: 'authenticated', actions: ['list', 'view', 'create', 'update', 'delete'], rowScope: 'filtered', condition: 'user = @request.auth.id' },
        ],
      },
      {
        resourceType: 'function',
        resourceName: 'calculate-discount',
        enabled: true,
        rules: [{ id: 'ecom_calc_discount', subject: 'public', actions: ['invoke'] }],
      },
      {
        resourceType: 'function',
        resourceName: 'upvote-review',
        enabled: true,
        rules: [{ id: 'ecom_upvote_review', subject: 'authenticated', actions: ['invoke'] }],
      },
      {
        resourceType: 'function',
        resourceName: 'validate-order',
        enabled: true,
        rules: [{ id: 'ecom_validate_order', subject: 'public', actions: ['invoke'] }],
      },
      {
        resourceType: 'function',
        resourceName: 'generate-tracking-label',
        enabled: true,
        rules: [{ id: 'ecom_tracking_label', subject: 'authenticated', actions: ['invoke'] }],
      },
      {
        resourceType: 'function',
        resourceName: 'grant-loyalty-points',
        enabled: true,
        rules: [{ id: 'ecom_loyalty_points', subject: 'authenticated', actions: ['invoke'] }],
      },
      {
        resourceType: 'flow',
        resourceName: 'checkout-promotion-flow',
        enabled: true,
        rules: [{ id: 'ecom_checkout_promo_flow', subject: 'public', actions: ['execute'] }],
      },
    ];
  },
};
