import { TemplateDefinition } from '../types';
import { CreateAccessPolicyDto } from '../../authz/types';
import { getStoreManagerEmail, getStoreManagerRule } from './ecommerce/access';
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
  get policies(): CreateAccessPolicyDto[] {
    const managerRule = getStoreManagerRule();
    return [
      {
        id: 'pol_ecom_categories_read',
        name: 'Storefront Categories Read',
        subjectType: 'public' as const,
        resourceType: 'collection' as const,
        resourceName: 'categories',
        actions: ['list', 'view'],
        rowScope: 'all' as const,
      },
      {
        id: 'pol_ecom_categories_manager',
        name: 'Store Manager Categories Write',
        subjectType: 'authenticated' as const,
        resourceType: 'collection' as const,
        resourceName: 'categories',
        actions: ['create', 'update', 'delete'],
        rowScope: 'filtered' as const,
        condition: managerRule,
      },
      {
        id: 'pol_ecom_products_read',
        name: 'Storefront Products Read',
        subjectType: 'public' as const,
        resourceType: 'collection' as const,
        resourceName: 'products',
        actions: ['list', 'view'],
        rowScope: 'all' as const,
      },
      {
        id: 'pol_ecom_products_manager',
        name: 'Store Manager Products Write',
        subjectType: 'authenticated' as const,
        resourceType: 'collection' as const,
        resourceName: 'products',
        actions: ['create', 'update', 'delete'],
        rowScope: 'filtered' as const,
        condition: managerRule,
      },
      {
        id: 'pol_ecom_social_proof_read',
        name: 'Product Social Proof Read',
        subjectType: 'public' as const,
        resourceType: 'collection' as const,
        resourceName: 'product_social_proof',
        actions: ['list', 'view'],
        rowScope: 'all' as const,
      },
      {
        id: 'pol_ecom_manager_order_insights',
        name: 'Store Manager Order Insights',
        subjectType: 'authenticated' as const,
        resourceType: 'collection' as const,
        resourceName: 'manager_order_insights',
        actions: ['list', 'view'],
        rowScope: 'filtered' as const,
        condition: managerRule,
      },
      {
        id: 'pol_ecom_manager_catalog_insights',
        name: 'Store Manager Catalog Insights',
        subjectType: 'authenticated' as const,
        resourceType: 'collection' as const,
        resourceName: 'manager_catalog_insights',
        actions: ['list', 'view'],
        rowScope: 'filtered' as const,
        condition: managerRule,
      },
      {
        id: 'pol_ecom_orders_owner',
        name: 'Customer Own Orders',
        subjectType: 'authenticated' as const,
        resourceType: 'collection' as const,
        resourceName: 'orders',
        actions: ['list', 'view', 'create', 'update'],
        rowScope: 'filtered' as const,
        condition: `user = @request.auth.id || ${managerRule}`,
      },
      {
        id: 'pol_ecom_reviews_read',
        name: 'Storefront Reviews Read',
        subjectType: 'public' as const,
        resourceType: 'collection' as const,
        resourceName: 'reviews',
        actions: ['list', 'view'],
        rowScope: 'all' as const,
      },
      {
        id: 'pol_ecom_reviews_owner',
        name: 'Customer Own Reviews Write',
        subjectType: 'authenticated' as const,
        resourceType: 'collection' as const,
        resourceName: 'reviews',
        actions: ['create', 'update', 'delete'],
        rowScope: 'filtered' as const,
        condition: `user = @request.auth.id || ${managerRule}`,
      },
      {
        id: 'pol_ecom_favorites_owner',
        name: 'Customer Own Favorites',
        subjectType: 'authenticated' as const,
        resourceType: 'collection' as const,
        resourceName: 'favorites',
        actions: ['list', 'view', 'create', 'update', 'delete'],
        rowScope: 'filtered' as const,
        condition: 'user = @request.auth.id',
      },
      {
        id: 'pol_ecom_cart_owner',
        name: 'Customer Own Cart',
        subjectType: 'authenticated' as const,
        resourceType: 'collection' as const,
        resourceName: 'cart_items',
        actions: ['list', 'view', 'create', 'update', 'delete'],
        rowScope: 'filtered' as const,
        condition: 'user = @request.auth.id',
      },
      {
        id: 'pol_ecom_calc_discount',
        name: 'Storefront Calculate Discount',
        subjectType: 'public' as const,
        resourceType: 'function' as const,
        resourceName: 'calculate-discount',
        actions: ['invoke'],
      },
      {
        id: 'pol_ecom_upvote_review',
        name: 'Authenticated Upvote Review',
        subjectType: 'authenticated' as const,
        resourceType: 'function' as const,
        resourceName: 'upvote-review',
        actions: ['invoke'],
      },
      {
        id: 'pol_ecom_validate_order',
        name: 'Storefront Validate Order',
        subjectType: 'public' as const,
        resourceType: 'function' as const,
        resourceName: 'validate-order',
        actions: ['invoke'],
      },
      {
        id: 'pol_ecom_tracking_label',
        name: 'Fulfillment Tracking Label',
        subjectType: 'authenticated' as const,
        resourceType: 'function' as const,
        resourceName: 'generate-tracking-label',
        actions: ['invoke'],
      },
      {
        id: 'pol_ecom_loyalty_points',
        name: 'Fulfillment Loyalty Points',
        subjectType: 'authenticated' as const,
        resourceType: 'function' as const,
        resourceName: 'grant-loyalty-points',
        actions: ['invoke'],
      },
      {
        id: 'pol_ecom_checkout_promo_flow',
        name: 'Storefront Checkout Promotion Flow',
        subjectType: 'public' as const,
        resourceType: 'flow' as const,
        resourceName: 'CheckoutPromotionFlow',
        actions: ['execute'],
      },
    ];
  },
};
