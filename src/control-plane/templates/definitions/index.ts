import { TemplateDefinition } from '../types';
import {
  ecommerceTemplate,
  ECOMMERCE_ROLES,
  SHOPPER_PERMISSIONS,
  SHOPPER_ROLE_NAME,
  STORE_MANAGER_PERMISSIONS,
  STORE_MANAGER_ROLE_NAME,
  getStoreManagerEmail,
  getStoreManagerRule,
  SEEDED_PRODUCT_VARIANTS,
} from './ecommerce';
import { blogTemplate } from './blog';
import { crmTemplate } from './crm';

export {
  ecommerceTemplate,
  ECOMMERCE_ROLES,
  SHOPPER_PERMISSIONS,
  SHOPPER_ROLE_NAME,
  STORE_MANAGER_PERMISSIONS,
  STORE_MANAGER_ROLE_NAME,
  blogTemplate,
  crmTemplate,
  getStoreManagerEmail,
  getStoreManagerRule,
  SEEDED_PRODUCT_VARIANTS,
};

export const STARTER_TEMPLATES: TemplateDefinition[] = [
  ecommerceTemplate,
  blogTemplate,
  crmTemplate,
];
