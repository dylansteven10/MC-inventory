import {

  EC2Client,

  DescribeInstancesCommand,
  DescribeSecurityGroupsCommand,
  SecurityGroup

} from "@aws-sdk/client-ec2";

import {

  SSMClient,
  DescribeInstanceInformationCommand

} from "@aws-sdk/client-ssm";

import {

  formatAwsTags

} from "./tags";

import type {

  AWSAccount

} from "./accounts";

export async function getAWSEC2Inventory(

  account: AWSAccount

) {

  const credentials = {

    accessKeyId:
      account.accessKeyId,

    secretAccessKey:
      account.secretAccessKey

  };

  const ec2Client =
    new EC2Client({

      region: account.region,
      credentials

    });

  const ssmClient =
    new SSMClient({

      region: account.region,
      credentials

    });

  /* ───────────────────────────── */
  /* SECURITY GROUPS */
  /* ───────────────────────────── */

  // DescribeSecurityGroups también pagina: recorrer todas las páginas.

  const sgGroups:
    SecurityGroup[] =
    [];

  let sgNextToken:
    string | undefined;

  do {

    const sgPage =
      await ec2Client.send(

        new DescribeSecurityGroupsCommand({

          NextToken: sgNextToken

        })

      );

    sgGroups.push(

      ...(sgPage.SecurityGroups || [])

    );

    sgNextToken =
      sgPage.NextToken;

  } while (sgNextToken);

  const sgMap =
    new Map();

  for (const sg of sgGroups) {

    sgMap.set(

      sg.GroupId,

      {

        id:
          sg.GroupId || "N/A",

        name:
          sg.GroupName || "N/A",

        inboundRules:

          (sg.IpPermissions || []).flatMap((rule) =>

            (rule.IpRanges || []).map((range) => ({

              protocol:
                rule.IpProtocol,

              fromPort:
                rule.FromPort,

              toPort:
                rule.ToPort,

              cidr:
                range.CidrIp,

              direction:
                "inbound"

            }))

          ),

        outboundRules:

          (sg.IpPermissionsEgress || []).flatMap((rule) =>

            (rule.IpRanges || []).map((range) => ({

              protocol:
                rule.IpProtocol,

              fromPort:
                rule.FromPort,

              toPort:
                rule.ToPort,

              cidr:
                range.CidrIp,

              direction:
                "outbound"

            }))

          )

      }

    );

  }

  /* ───────────────────────────── */
  /* SSM MANAGED INSTANCES */
  /* ───────────────────────────── */

  // DescribeInstanceInformation devuelve ~10 instancias por página: sin
  // recorrer el NextToken solo la primera página quedaba como "SSM
  // administrado" y el resto desaparecía del módulo de Comandos aunque el
  // agente funcionara (bug reportado 3 dic 2026: siga-antioquia listaba
  // 10 de 22 instancias SSM Online — jboss-1 y jboss-3 no aparecían).

  const managedInstances =
    new Set<string>();

  let ssmNextToken:
    string | undefined;

  do {

    const ssmData =
      await ssmClient.send(

        new DescribeInstanceInformationCommand({

          NextToken: ssmNextToken

        })

      );

    for (const info of (ssmData.InstanceInformationList || [])) {

      if (info.InstanceId) {

        managedInstances.add(info.InstanceId);

      }

    }

    ssmNextToken =
      ssmData.NextToken;

  } while (ssmNextToken);

  /* ───────────────────────────── */
  /* EC2 */
  /* ───────────────────────────── */

  const inventory: any[] = [];

  // DescribeInstances también pagina: recorrer todas las páginas.

  let ec2NextToken:
    string | undefined;

  do {

    const data =
      await ec2Client.send(

        new DescribeInstancesCommand({

          NextToken: ec2NextToken

        })

      );

    data.Reservations?.forEach((reservation) => {

    reservation.Instances?.forEach((instance) => {

      const id =
        instance.InstanceId || "";

      inventory.push({

        uniqueKey:
          `AWS-${account.id}-EC2-${id}`,

        provider:
          "AWS",

        accountName:
          account.name,

        accountId:
          account.id,

        service:
          "EC2",

        name:
          instance.Tags?.find(

            (t) => t.Key === "Name"

          )?.Value || "N/A",

        id,

        host:
          instance.PrivateIpAddress || "N/A",

        privateIp:
          instance.PrivateIpAddress || "N/A",

        publicIp:
          instance.PublicIpAddress || "N/A",

        status:
          instance.State?.Name || "UNKNOWN",

        operatingSystem:
          instance.PlatformDetails || "Linux/Unix",

        platform:
          instance.PlatformDetails || "Linux/Unix",

        architecture:
          instance.Architecture || "N/A",

        imageId:
          instance.ImageId || "N/A",

        instanceType:
          instance.InstanceType || "N/A",

        vpcId:
          instance.VpcId || "N/A",

        subnetId:
          instance.SubnetId || "N/A",

        availabilityZone:
          instance.Placement?.AvailabilityZone || "N/A",

        launchTime:
          instance.LaunchTime?.toISOString() || "N/A",

        ssmManaged:
          managedInstances.has(id),

        securityGroups:

          (instance.SecurityGroups || []).map((sg) =>

            sgMap.get(
              sg.GroupId
            )

          ).filter(Boolean),

        tags:
          formatAwsTags(
            instance.Tags
          )

      });

    });

    });

    ec2NextToken =
      data.NextToken;

  } while (ec2NextToken);

  return inventory;

}