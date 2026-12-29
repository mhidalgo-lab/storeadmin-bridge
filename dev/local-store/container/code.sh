#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Downloads the store. Safe to run again.
#   mageos    Mage-OS and two modules; the third, mage-os/module-rma, is part of Mage-OS
#   commerce  Adobe Commerce and B2B. Reads the repo.magento.com login from stdin, into memory only.
set -eu
cd /var/www/html
if [ "$EDITION" = commerce ]; then
  COMPOSER_AUTH="$(cat)"
  export COMPOSER_AUTH
  repo=https://repo.magento.com/ project=magento/project-enterprise-edition=2.4.9
  extra=magento/extension-b2b:1.5.3
else
  repo=https://repo.mage-os.org/ project=mage-os/project-community-edition=4.2.0
  extra='ethanyehuda/magento2-cronjobmanager:2.3.1 magefan/module-blog:2.17.2'
fi
if [ ! -f composer.json ]; then
  composer create-project --no-interaction --no-progress --no-install --repository-url="$repo" "$project" .
fi
if [ "$EDITION" = commerce ]; then
  # Adobe Commerce 2.4.9 needs predis 2, which Composer blocks for four low and medium advisories about Redis
  # connections. This store does not use Redis and listens on loopback only. Everything else stays blocked.
  composer config --json policy.advisories.ignore-id \
    '["PKSA-b9nx-czcm-7mvn", "PKSA-hqv4-17sz-1xjt", "PKSA-9dc3-9gw5-3ypy", "PKSA-b567-hr8h-6y87"]'
fi
# shellcheck disable=SC2086
composer require --no-interaction --no-progress $extra
chmod u+x bin/magento
