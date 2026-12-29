#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Installs the store, then creates an integration and prints its credentials (setup.sh saves them).
set -eu
cd /var/www/html
if [ ! -f app/etc/env.php ]; then
  php bin/magento setup:install --no-interaction \
    --base-url="http://localhost:${STORE_PORT}/" --backend-frontname=admin \
    --db-host=db --db-name=store --db-user=store --db-password="$DB_PASSWORD" \
    --search-engine=opensearch --opensearch-host=search --opensearch-port=9200 \
    --admin-user=admin --admin-password="$ADMIN_PASSWORD" --admin-email=admin@example.com \
    --admin-firstname=Local --admin-lastname=Admin --use-rewrites=1 >&2
fi
php bin/magento setup:upgrade --keep-generated >&2
php bin/magento deploy:mode:set developer --skip-compilation >&2
php /opt/store/integration.php
