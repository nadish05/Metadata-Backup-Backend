'use strict';

const {
    verifyCombinedDeploymentSource
} = require('../services/deploymentCombinedSourceVerification.service');
const {
    DeploymentLwcBindingError,
    buildBindingBlockedEnvelope
} = require('../services/deploymentLwcValidationBinding.service');

exports.verifyCombinedDeploymentSource = async (req, res) => {
    try {
        const { refreshToken, instanceUrl, orgId, deploymentPackage } = req.body || {};

        const result = await verifyCombinedDeploymentSource({
            refreshToken,
            instanceUrl,
            orgId,
            deploymentPackage
        });

        return res.status(200).json(result);
    } catch (error) {
        if (error instanceof DeploymentLwcBindingError) {
            const blocked = buildBindingBlockedEnvelope(error);

            return res.status(409).json({
                success: false,
                combinedSourceVerification: {
                    status: 'BLOCKED',
                    code: error.code,
                    message: error.message,
                    details: error.details || null
                },
                lwcValidationBinding: blocked.lwcValidationBinding
            });
        }

        console.error('COMBINED SOURCE VERIFICATION ERROR');
        console.error(error);

        return res.status(500).json({
            success: false,
            error: error.message || 'Combined source verification failed.'
        });
    }
};