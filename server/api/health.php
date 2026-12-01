<?php
declare(strict_types=1);

require_once dirname(__DIR__) . '/lib/bootstrap.php';

require_method('GET');

json_out([
    'ok'      => true,
    'service' => 'wenchen-ssh-cloud',
    'version' => '1.0.0',
    'time'    => date('Y-m-d H:i:s'),
]);
