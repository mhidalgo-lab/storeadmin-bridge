#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Downloads the store and two modules. The third, mage-os/module-rma, is part of Mage-OS. Safe to run again.
set -eu
cd /var/www/html
if [ ! -f composer.json ]; then
  composer create-project --no-interaction --no-progress --no-install \
    --repository-url=https://repo.mage-os.org/ mage-os/project-community-edition=4.2.0 .
fi
composer require --no-interaction --no-progress \
  ethanyehuda/magento2-cronjobmanager:2.3.1 magefan/module-blog:2.17.2
chmod u+x bin/magento
