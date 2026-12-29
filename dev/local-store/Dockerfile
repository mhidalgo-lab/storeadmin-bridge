# SPDX-License-Identifier: Apache-2.0
FROM php:8.4-fpm
COPY --from=mlocati/php-extension-installer:2 /usr/bin/install-php-extensions /usr/local/bin/
RUN install-php-extensions bcmath ftp gd intl pcntl pdo_mysql soap sockets xsl zip opcache \
 && apt-get update && apt-get install -y --no-install-recommends git unzip && rm -rf /var/lib/apt/lists/* \
 && printf 'memory_limit=2G\nrealpath_cache_size=10M\nrealpath_cache_ttl=7200\nopcache.memory_consumption=256\nopcache.max_accelerated_files=60000\n' > /usr/local/etc/php/conf.d/store.ini \
 && mkdir -p /var/www/html /var/www/composer && chown -R www-data:www-data /var/www
COPY --from=composer:2 /usr/bin/composer /usr/local/bin/composer
ENV COMPOSER_HOME=/var/www/composer
USER www-data
WORKDIR /var/www/html
