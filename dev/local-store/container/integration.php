<?php
// SPDX-License-Identifier: Apache-2.0
// Creates (or replaces) a local integration and prints its OAuth credentials as environment lines.
declare(strict_types=1);

use Magento\Framework\App\Bootstrap;
use Magento\Integration\Api\IntegrationServiceInterface;
use Magento\Integration\Api\OauthServiceInterface;

require '/var/www/html/app/bootstrap.php';
$om = Bootstrap::create(BP, $_SERVER)->getObjectManager();
$om->get(\Magento\Framework\App\State::class)->setAreaCode('adminhtml');
$integrations = $om->get(IntegrationServiceInterface::class);
$oauth = $om->get(OauthServiceInterface::class);

$name = 'storeadmin-bridge-local';
$old = $integrations->findByName($name);
if ($old->getId()) {
    $integrations->delete($old->getId());
}
$new = $integrations->create(['name' => $name, 'status' => 1, 'all_resources' => 1]);
$oauth->createAccessToken($new->getConsumerId(), true);
$consumer = $oauth->loadConsumer($new->getConsumerId());
$token = $oauth->getAccessToken($new->getConsumerId());

printf("LOCAL_CONSUMER_KEY=%s\nLOCAL_CONSUMER_SECRET=%s\n", $consumer->getKey(), $consumer->getSecret());
printf("LOCAL_ACCESS_TOKEN=%s\nLOCAL_ACCESS_TOKEN_SECRET=%s\n", $token->getToken(), $token->getSecret());
