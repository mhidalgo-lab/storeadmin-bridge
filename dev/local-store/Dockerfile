# SPDX-License-Identifier: Apache-2.0
FROM php:8.4-fpm@sha256:5361cdab417e1b2b01e23634a5e093b12ad3a8c1fbcac4ee9e0e954fad2ba5d7
COPY --from=mlocati/php-extension-installer:2@sha256:584fcc217b94a10187367552f6571cd8680ee4bf22bd752f1087a7d55e35e7de /usr/bin/install-php-extensions /usr/local/bin/
RUN install-php-extensions bcmath ftp gd intl pcntl pdo_mysql soap sockets xsl zip opcache \
 && apt-get update && apt-get install -y --no-install-recommends git unzip && rm -rf /var/lib/apt/lists/* \
 && printf 'memory_limit=2G\nrealpath_cache_size=10M\nrealpath_cache_ttl=7200\nopcache.memory_consumption=256\nopcache.max_accelerated_files=60000\n' > /usr/local/etc/php/conf.d/store.ini \
 && mkdir -p /var/www/html /var/www/composer && chown -R www-data:www-data /var/www
COPY --from=composer:2@sha256:e9b7acaf51666397cca0df2e570b7e1bf01a3bb8154737244025b6e215baaa0e /usr/bin/composer /usr/local/bin/composer
ENV COMPOSER_HOME=/var/www/composer
USER www-data
WORKDIR /var/www/html
