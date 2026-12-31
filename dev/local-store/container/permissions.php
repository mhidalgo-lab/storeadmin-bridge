<?php
// SPDX-License-Identifier: Apache-2.0
// For permissions-check.ts, over stdin: `php /dev/stdin '<json list of permissions as the admin names them>'` makes a
// throwaway integration with only those and prints it as JSON. Without a list it deletes the integration.
declare(strict_types=1);

use Magento\Framework\Acl\AclResource\ProviderInterface;
use Magento\Framework\App\Bootstrap;
use Magento\Integration\Api\IntegrationServiceInterface;
use Magento\Integration\Api\OauthServiceInterface;

require '/var/www/html/app/bootstrap.php';
$om = Bootstrap::create(BP, $_SERVER)->getObjectManager();
$om->get(\Magento\Framework\App\State::class)->setAreaCode('adminhtml');
$integrations = $om->get(IntegrationServiceInterface::class);
$oauth = $om->get(OauthServiceInterface::class);

$name = 'storeadmin-bridge-permissions-check';
$old = $integrations->findByName($name);
if ($old->getId()) {
    $integrations->delete($old->getId());
}
if (!isset($argv[1])) {
    exit(0);
}
$ids = [];
$walk = function (array $nodes, string $above) use (&$walk, &$ids): void {
    foreach ($nodes as $node) {
        $path = $above === '' ? (string)$node['title'] : $above . ' > ' . $node['title'];
        $ids[$path] ??= $node['id'];
        $walk($node['children'] ?? [], $path);
    }
};
foreach ($om->get(ProviderInterface::class)->getAclResources() as $root) {
    $walk($root['children'] ?? [], '');
}
$wanted = json_decode($argv[1], true, 512, JSON_THROW_ON_ERROR);
$found = array_intersect_key($ids, array_flip($wanted));
$new = $integrations->create([
    'name' => $name,
    'status' => 1,
    'all_resources' => 0,
    'resource' => array_values($found),
]);
$oauth->createAccessToken($new->getConsumerId(), true);
$consumer = $oauth->loadConsumer($new->getConsumerId());
$token = $oauth->getAccessToken($new->getConsumerId());
echo json_encode([
    'unknown' => array_values(array_diff($wanted, array_keys($found))),
    'env' => [
        'SAB_CONSUMER_KEY' => $consumer->getKey(),
        'SAB_CONSUMER_SECRET' => $consumer->getSecret(),
        'SAB_ACCESS_TOKEN' => $token->getToken(),
        'SAB_ACCESS_TOKEN_SECRET' => $token->getSecret(),
    ],
]);
